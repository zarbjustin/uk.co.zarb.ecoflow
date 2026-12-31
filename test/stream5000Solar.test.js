'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { listenSolar, offerSolarFrame, SolarGeneration, solarStoredWh } = require('../.homeybuild/lib/stream5000Solar');
const captures = require('./fixtures/stream5000PvResearch.json');
const auth = require('../.homeybuild/lib/appAuthPairing');
const { unit_a: A, unit_b: B } = captures;
const session = { host: 'https://api-e.ecoflow.com', userId: 'solar-test' };

function vi(value) {
  const bytes = [];
  do { bytes.push((value & 127) + (value > 127 ? 128 : 0)); value = Math.floor(value / 128); } while (value);
  return Buffer.from(bytes);
}
function bytes(key, data) {
  return Buffer.concat([vi(key * 8 + 2), vi(data.length), Buffer.from(data)]);
}
function float(key, watts) {
  const encoded = Buffer.alloc(4);
  encoded.writeFloatLE(watts);
  return Buffer.concat([vi(key * 8 + 5), encoded]);
}
function entry(sn, ...fields) {
  return bytes(1, Buffer.concat([bytes(1, sn), ...fields]));
}
function frame(sn, data) {
  return bytes(1, Buffer.concat([bytes(1, data), vi(64), vi(254), vi(72), vi(39), bytes(25, sn)]));
}
const report = (sn, ...entries) => frame(sn, bytes(50, Buffer.concat(entries)));
const receipt = (at, extras = {}) => ({
  retained: false, duplicate: false, receivedAt: at, receivedMonoMs: at,
  connectionEpoch: 1, isCurrent: () => true, ...extras,
});
const topic = sn => '/app/device/property/' + sn;
const send = (homey, sn, data, at, extras) => offerSolarFrame(homey, data, topic(sn), receipt(at, extras));

test('linked ES21 sources count their explicit MPPT totals once across two live reporter topics', () => {
  const homey = {};
  const meters = [A, B].map(sn => {
    const meter = new SolarGeneration(0);
    listenSolar(homey, sn, (reporter, w, r) => meter.observe(reporter, w, r, r.receivedAt));
    return meter;
  });
  const data = Buffer.from(captures.frames[2].pdata_hex, 'hex');
  for (const at of [1000, 61000]) {
    send(homey, B, frame(B, data), at);
    send(homey, A, frame(A, data), at + 1);
  }
  const [a, b] = meters;
  assert.equal(a.power(61001), 216);
  assert.ok(Math.abs(b.power(61001) - 201.96947) < 0.001);
  assert.ok(Math.abs(a.wh + b.wh - (216 + 201.96947) / 60) < 0.0001);
  assert.throws(() => listenSolar(homey, A, () => {}), /Duplicate/);
});

test('the MQTT router offers one solar frame per transport delivery even with multiple drivers subscribed', () => {
  const { EcoFlowAppMqtt } = require('../.homeybuild/lib/EcoFlowAppMqtt');
  const app = {}; const observed = [];
  listenSolar(app, A, (_, watts) => observed.push(watts));
  const mqtt = new EcoFlowAppMqtt({ client: {}, observeSolar: (...args) => offerSolarFrame(app, ...args) });
  mqtt.client = { connected: true }; mqtt.connectionEpoch = 1;
  mqtt.handlers.set(B, new Set([() => {}, () => {}]));
  const data = report(B, entry(A, float(3, 216)));
  const delivery = { retain: false, dup: false };
  mqtt.onMessage(topic(B), data, delivery);
  mqtt.onMessage(topic(B), data, { ...delivery, dup: true });
  mqtt.onMessage(topic(B), data, { ...delivery, retain: true });
  mqtt.handlers.delete(B);
  mqtt.onMessage(topic(B), data, delivery);
  assert.deepEqual(observed, [216]);
});

test('unrelated, duplicate, retained, wrong-topic and retired deliveries cannot renew solar generation', () => {
  const homey = {}; const readings = [];
  const off = listenSolar(homey, A, (_, w) => readings.push(w));
  const data = report(A, entry(A, float(3, 100)));
  send(homey, A, data, 1000);
  for (const extras of [{ duplicate: true }, { retained: true }, { isCurrent: () => false }, { connectionEpoch: undefined }]) {
    send(homey, A, data, 2000, extras);
  }
  offerSolarFrame(homey, data, '/app/user/' + A + '/thing/property/get_reply', receipt(2000));
  send(homey, B, data, 2000); // Foreign header
  send(homey, A, report(A, entry(B, float(3, 500))), 2000);
  send(homey, A, frame(A, bytes(11, float(9, 900))), 2000); // system solar node
  assert.deepEqual(readings, [100]);
  send(homey, A, report(A, entry(A, float(9, 120))), 3000);
  send(homey, A, report(A, entry(A)), 4000);
  send(homey, A, report(A, entry(A, float(3, -1))), 5000);
  send(homey, A, report(A, entry(A, float(3, 50)), entry(A, float(3, 40))), 6000);
  send(homey, A, report(A, entry(A, float(3, 0))), 7000);
  assert.deepEqual(readings, [100, null, null, null, null, 0]);
  off(); send(homey, A, data, 8000); assert.equal(readings.length, 6);
});

test('expiry, failover, reconnect and invalid readings re-anchor without downtime fill', () => {
  const g = new SolarGeneration(2);
  const obs = (src, w, t, epoch = 1) => g.observe(src, w, receipt(t, { connectionEpoch: epoch }), t);
  obs(B, 600, 1000); obs(B, 600, 61000); assert.equal(g.wh, 12);
  obs(A, 1200, 91000); assert.equal(g.wh, 12);
  obs(B, 900, 50000); assert.equal(g.power(91000), 600);
  assert.equal(g.power(241000), null);
  obs(A, 1200, 241000); assert.equal(g.wh, 12);
  obs(A, 1200, 242000, 2); assert.equal(g.wh, 12);
  obs(A, null, 243000, 2); obs(A, 0, 244000, 2);
  assert.equal(g.wh, 12); assert.equal(g.power(244000), 0);
  assert.equal(g.power(240000), null);
  assert.equal(g.power(244001), null, 'a clock correction cannot resurrect an invalidated anchor');
});

test('solar restart restores a precise same-unit counter and protects unsupported history', () => {
  assert.equal(solarStoredWh({ version: 1, sn: A, wh: 1000.6 }, 1.001, A), 1000.6);
  assert.equal(solarStoredWh({ version: 1, sn: A, wh: 1000.6 }, 1.005, A), 1.005 * 1000);
  assert.equal(solarStoredWh({ version: 1, sn: A, wh: 0 }, 1, B), null);
  assert.equal(solarStoredWh({ version: 2, sn: A, wh: 0 }, 1, A), null);
  assert.equal(solarStoredWh(null, -1, A), null);
  assert.equal(solarStoredWh(null, null, A), 0);
});

function loadDriver(name) {
  const load = Module._load;
  try {
    Module._load = function(request, ...args) {
      if (request === 'homey') return { Device: class {}, Driver: class {} };
      return load.call(this, request, ...args);
    };
    return require('../.homeybuild/drivers/stream_5000_solar/' + name);
  } finally { Module._load = load; }
}

test('pairing groups two linked units once, excludes shared or occupied systems and binds selection to its main', async t => {
  const Driver = loadDriver('driver'); const driver = new Driver(); const handlers = new Map();
  const client = { getSession: async () => session, getDeviceList: async () =>
    [A, B, 'ES22TESTAC5000', 'BK61TESTULTRA', 'ES21TESTSHARED'].map(sn => ({ sn, shared: sn.endsWith('SHARED') })) };
  const existing = { getData: () => ({ sn: 'ES22TESTAC5000' }), getStoreValue: () => undefined };
  driver.homey = { __: key => key, settings: { get: () => 'test' },
    drivers: { getDriver: id => ({ getDevices: () => id === 'stream_5000_solar' ? [existing] : [] }) } };
  t.mock.method(require('../.homeybuild/lib/pairing'), 'clientFromSettings', () => ({
    getMainSn: async sn => sn === A ? B : sn,
  }));
  let beforeAdd;
  t.mock.method(auth, 'registerAppAuthHandlers', (_, __, options) => {
    beforeAdd = options.beforeAdd; return { getClient: () => client };
  });
  await driver.onPair({ setHandler: (key, fn) => handlers.set(key, fn) });
  const list = await handlers.get('list_devices')();
  assert.deepEqual(list.map(d => d.data), [{ sn: B }]);
  assert.throws(() => beforeAdd({ ...list[0], data: { sn: A } }));
  assert.throws(() => beforeAdd({ ...list[0], store: { solarAccountBinding: 'wrong' } }));
  assert.throws(() => beforeAdd({ ...list[0], store: { ...list[0].store, solarGeneration: { version: 1, sn: B, wh: 99999 } } }));
  await beforeAdd(list[0]); assert.throws(() => beforeAdd(list[0]));
});

test('real solar device projects native W/kWh, expires live power and preserves totals across restart', async t => {
  const Device = loadDriver('device'); let now = 100000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(auth, 'appAuthClientFromSettings', () => ({ getSession: async () => session, getDeviceList: async () => [{ sn: A, shared: false }] }));
  const settings = new EventEmitter(); const intervals = new Set(); const subscribed = new Set();
  settings.get = () => undefined;
  const homey = { settings, __: key => key, setInterval: fn => { intervals.add(fn); return fn; },
    clearInterval: fn => intervals.delete(fn), setTimeout: () => 1, clearTimeout: () => {},
    app: { subscribeAppRealtime: async (_, fn) => { subscribed.add(fn); return true; },
      unsubscribeAppRealtime: (_, fn) => subscribed.delete(fn) } };
  const values = { measure_power: 999, meter_power: 1.001 };
  const store = { solarAccountBinding: auth.appAccountBinding(session), solarGeneration: { version: 1, sn: A, wh: 1000.6 } };
  const start = async () => {
    const d = new Device();
    Object.assign(d, { homey, getData: () => ({ sn: A }), getStoreValue: key => store[key],
      setStoreValue: async (key, v) => { store[key] = v; }, getCapabilityValue: key => values[key],
      setCapabilityValue: async (key, v) => { values[key] = v; }, getAvailable: () => d.available,
      setAvailable: async () => { d.available = true; }, setUnavailable: async () => { d.available = false; },
      error: assert.fail });
    await d.onInit(); return d;
  };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const snapshot = report(A, entry(A, float(3, 600)), entry(B, float(3, 900)));
  let d = await start();
  send(homey.app, A, snapshot, now); now += 60000; send(homey.app, A, snapshot, now); await flush();
  assert.equal(values.measure_power, 600); assert.equal(d.available, true);
  assert.equal(values.meter_power, 1.0106);
  now += 180000; for (const fn of intervals) fn(); await flush();
  assert.equal(values.measure_power, null); assert.equal(d.available, false); assert.equal(values.meter_power, 1.0106);
  await d.onUninit(); assert.equal(store.solarGeneration.wh, 1010.6);
  assert.equal(subscribed.size, 0); assert.equal(intervals.size, 0);
  d = await start(); now += 600000; send(homey.app, A, snapshot, now); await flush();
  assert.equal(values.meter_power, 1.0106);
  settings.emit('set', 'appAuthEmail');
  send(homey.app, A, snapshot, now + 1000); await flush();
  assert.equal(values.measure_power, null); assert.equal(subscribed.size, 0);
  await d.onUninit(); assert.equal(settings.listenerCount('set'), 0);
});

const C = 'ES21TESTNEWMAIN';

async function solarRig(t, { keys = true, peers = [A, B, C] } = {}) {
  const { EcoFlowAppMqtt } = require('../.homeybuild/lib/EcoFlowAppMqtt');
  const pairing = require('../.homeybuild/lib/pairing');
  const Device = loadDriver('device');
  let now = 100000;
  const rig = { main: B, lookups: 0, warnings: [], inventory: peers.map(sn => ({ sn, shared: false })) };
  t.mock.method(Date, 'now', () => now);
  t.mock.method(auth, 'appAuthClientFromSettings', () => ({
    getSession: async () => session, getDeviceList: async () => rig.inventory,
  }));
  t.mock.method(pairing, 'clientFromSettings', () => ({
    getMainSn: async (sn, options) => {
      assert.equal(sn, A); assert.equal(options.fresh, true);
      rig.lookups++;
      if (rig.pending) return rig.pending;
      if (rig.failure) throw Error('test lookup unavailable');
      return rig.main;
    },
  }));
  const settings = new EventEmitter();
  settings.get = key => keys && ['accessKey', 'secretKey'].includes(key) ? 'synthetic' : undefined;
  const mqtt = new EcoFlowAppMqtt({ client: {}, observeSolar: (data, address, r) =>
    offerSolarFrame(app, data, address, { ...r, receivedMonoMs: now }) });
  mqtt.connectionEpoch = 1; mqtt.client = { connected: true };
  // Keep the actual broker router and its per-consumer handler sets, skip network I/O.
  mqtt.subscribeTopics = () => {};
  mqtt.subscribeTopic = () => {};
  const app = {
    subscribeAppRealtime: async (sn, owner, active) => {
      if (!active()) return false;
      mqtt.subscribe(sn, owner);
      return true;
    },
    unsubscribeAppRealtime: (sn, owner) => mqtt.unsubscribe(sn, owner),
  };
  const timers = new Set();
  const homey = { app, settings, __: key => key, setInterval: fn => { timers.add(fn); return fn; },
    clearInterval: fn => timers.delete(fn), setTimeout: () => 1, clearTimeout: () => {} };
  const device = new Device(); const values = {};
  const store = { solarAccountBinding: auth.appAccountBinding(session) };
  Object.assign(device, { homey, getData: () => ({ sn: A }), getStoreValue: k => store[k],
    setStoreValue: async (k,v) => { store[k] = v; }, getCapabilityValue: k => values[k],
    setCapabilityValue: async (k,v) => { values[k] = v; }, getAvailable: () => device.available,
    setAvailable: async () => { device.available = true; }, setUnavailable: async () => { device.available = false; },
    error: msg => rig.warnings.push(msg) });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await device.onInit();
  t.after(() => device.onUninit());
  return Object.assign(rig, { mqtt, values, store, device, settings,
    advance: ms => { now += ms; },
    tick: async () => { for (const fn of timers) fn(); await flush(); },
    send: async (reporter, unit = A, watts = 240) => {
      mqtt.onMessage(topic(reporter), report(reporter, entry(unit, float(3, watts))), { retain:false, dup:false });
      await flush();
    } });
}

test('a member Solar tile alone subscribes to its verified main and counts repeated direct and relay reports once across reconnect', async t => {
  const r = await solarRig(t);
  assert.deepEqual([...r.mqtt.handlers.keys()].sort(), [A,B].sort());
  await r.send(B, B, 990); assert.equal(r.values.measure_power, null);
  await r.send(B);
  r.advance(5000); await r.send(A);
  r.advance(55000); await r.tick(); await r.send(B);
  r.advance(1000); await r.send(A);
  assert.equal(r.values.measure_power, 240); assert.equal(r.values.meter_power, 0.004);
  r.mqtt.client.connected = false; await r.tick(); assert.equal(r.device.available, false);
  r.mqtt.client = { connected:true }; r.mqtt.connectionEpoch++;
  r.advance(30000); await r.send(B); assert.equal(r.values.meter_power, 0.004);
  r.advance(60000); await r.tick(); await r.send(B); assert.equal(r.values.meter_power, 0.008);
  assert.equal(r.device.available, true);
});

test('relink drops old relay even when another consumer keeps it subscribed, and restarts the interval', async t => {
  const r = await solarRig(t);
  const other = () => {}; r.mqtt.subscribe(B, other);
  await r.send(B); r.advance(30000); await r.send(B);
  assert.equal(r.values.meter_power, 0.002);
  r.main = C; r.advance(30000); await r.tick();
  assert.deepEqual([...r.mqtt.handlers.get(B)], [other]);
  assert.equal(r.values.measure_power, null);
  await r.send(B, A, 1000); assert.equal(r.values.measure_power, null);
  await r.send(C); assert.equal(r.values.meter_power, 0.002);
  r.advance(60000); await r.tick(); await r.send(C); assert.equal(r.values.meter_power, 0.006);
  r.failure = true; r.advance(60000); await r.tick();
  assert.equal(r.mqtt.handlers.has(C), false);
  await r.send(B); assert.equal(r.values.measure_power, null);
  await r.send(A); assert.equal(r.values.meter_power, 0.006);
  await r.device.onUninit(); assert.deepEqual([...r.mqtt.handlers.keys()], [B]);
});

test('app-sign-in-only member can receive its sole owned peer; ambiguous or shared peers cannot supply it', async t => {
  const r = await solarRig(t, { keys:false, peers:[A,B] });
  await r.send(B, B); assert.equal(r.values.measure_power, null);
  await r.send(B); assert.equal(r.values.measure_power, 240);
  r.inventory.push({ sn:C, shared:false }); r.advance(60000); await r.tick();
  assert.equal(r.mqtt.handlers.has(B), false); assert.equal(r.mqtt.handlers.has(C), false);
  r.inventory = [{ sn:A,shared:false },{ sn:C,shared:true }];
  r.advance(60000); await r.tick(); assert.deepEqual([...r.mqtt.handlers.keys()], [A]);
  assert.equal(r.lookups, 0);
});

test('expired or cancelled main lookup cannot keep or recreate an old relay', async t => {
  const r = await solarRig(t); let finish;
  await r.send(B);
  r.pending = new Promise(resolve => { finish = resolve; });
  r.advance(60000); await r.tick();
  r.advance(60000); await r.tick();
  assert.equal(r.mqtt.handlers.has(B), false); assert.equal(r.values.measure_power, null);
  r.settings.emit('unset', 'appAuthEmail');
  finish(C); await r.tick();
  assert.equal(r.mqtt.handlers.size, 0);
});

test('official lookup cannot attach a shared or unrelated main and resumes on the next verified mapping', async t => {
  const r = await solarRig(t);
  await r.send(B);
  r.inventory = [{ sn: A, shared: false }, { sn: B, shared: true }, { sn: C, shared: false }];
  r.advance(60000); await r.tick();
  assert.deepEqual([...r.mqtt.handlers.keys()], [A]);
  r.main = 'ES21OUTSIDEACCOUNT'; r.advance(60000); await r.tick();
  assert.deepEqual([...r.mqtt.handlers.keys()], [A]);
  r.main = C; r.advance(60000); await r.tick();
  await r.send(C); assert.equal(r.values.measure_power, 240); assert.equal(r.values.meter_power, 0);
  r.main = A; r.advance(60000); await r.tick();
  assert.deepEqual([...r.mqtt.handlers.keys()], [A]);
  await r.send(A); assert.equal(r.values.meter_power, 0);
});

const GEN1 = 'BK61TESTGENONE';
const { solarSystems, systemSolarWatts } = require('../.homeybuild/lib/stream5000SolarSystems');
const inventory = (...ids) => ids.map(sn => ({ sn, shared: false }));
test('system PV accepts the documented total on either main generation, including zero; never adds units', () => {
  assert.equal(systemSolarWatts(A, { 'sysEnergyStreamReport-pvPwr': 720, powGetPv: 200, powGetPvSum: 350 }), 720);
  assert.equal(systemSolarWatts(B, { sysEnergyStreamReport: { pvPwr: 0 } }), 0);
  assert.equal(systemSolarWatts(GEN1, { powGetPvSum: 720, 'sysEnergyStreamReport-pvPwr': 200 }), 720);
  assert.equal(systemSolarWatts(A, { sysEnergyStreamReport: { bpPwr: 200 }, powGetPvSum: 999 }), undefined);
  for (const v of [null, NaN, -1, Infinity, '5']) assert.equal(systemSolarWatts(A, { sysEnergyStreamReport: { pvPwr: v } }), null);
  assert.equal(systemSolarWatts(A, { 'sysEnergyStreamReport-pvPwr': 0, sysEnergyStreamReport: { pvPwr: 10 } }), null);
});

test('mixed-generation grouping uses verified membership; Gen 1 Solar and micro owners block only their system', async t => {
  const paired = {};
  const ctx = { homey: { __: k => k, settings: { get: () => 'keys' },
    drivers: { getDriver: id => ({ getDevices: () => paired[id] || [] }) } } };
  const routes = { [A]: GEN1, [B]: GEN1, [C]: C, [GEN1]: GEN1, MI: GEN1 };
  t.mock.method(require('../.homeybuild/lib/pairing'), 'clientFromSettings', () => ({ getMainSn: async sn => routes[sn] }));
  const list = inventory(A, B, C, GEN1);
  for (const [id,sn] of [['stream_solar',GEN1], ['stream_micro','MI'], ['stream_5000_solar',B]]) {
    paired[id] = [{ getData: () => ({ sn }), getStoreValue: () => undefined }];
    const groups = await solarSystems(ctx,list);
    assert.equal(groups.length, 2);
    assert.equal(groups.find(g => g.main === C).occupied,false);
    const house = groups.find(g => g.main === GEN1);
    assert.deepEqual(house.units,[A,B].sort()); assert.equal(house.occupied,true);
    delete paired[id];
  }
  await assert.rejects(solarSystems(ctx,inventory(A,B)), /topology/);
  ctx.homey.settings.get = () => undefined;
  await assert.rejects(solarSystems(ctx,list), /topology/);
});

async function systemRig(t, members = [A, B, GEN1], prepare, duringRegistration) {
  const Device = loadDriver('device'); const device = new Device();
  let now = 100000, epoch = 1, main = A;
  const errors = [];
  const slots = new Map(), timers = new Set(), overlap = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(require('node:perf_hooks').performance, 'now', () => now);
  t.mock.method(auth, 'appAuthClientFromSettings', () => ({ getSession: async () => session, getDeviceList: async () => inventory(...members) }));
  t.mock.method(require('../.homeybuild/lib/pairing'), 'clientFromSettings', () => ({ getMainSn: async sn => { if (main === null && sn === B) throw Error("lookup"); return main || A; } }));
  const settings = new EventEmitter(); settings.get = () => 'keys';
  const store = { solarAccountBinding: auth.appAccountBinding(session), solarSystemMain: A, solarGeneration: { version:1,sn:A,wh:500 } };
  const values = {meter_power:0.5};
  prepare?.(store, values);
  const homey = { settings, __: k=>k, drivers:{ getDriver: id=>({ getDevices:()=> id==='stream_solar'?overlap:[] }) },
    app:{ subscribeRealtime:async (sn, handler, offline)=>{
      slots.set(sn,handler);
      if (duringRegistration) return duringRegistration({
        handler, offline, values, settings, advance(ms) { now += ms; },
      });
      return true;
    }, unsubscribeRealtime:sn=>slots.delete(sn) },
    setInterval:fn=>{timers.add(fn); return fn;}, clearInterval:fn=>timers.delete(fn), setTimeout:()=>1, clearTimeout:()=>{} };
  Object.assign(device, {homey, getData:()=>({sn:A}), getStoreValue:k=>store[k],setStoreValue:async(k,v)=>{store[k]=v;},
    getCapabilityValue:k=>values[k],setCapabilityValue:async(k,v)=>{values[k]=v;},getAvailable:()=>device.available,
    setUnavailable:async()=>{device.available=false;},setAvailable:async()=>{device.available=true;},error:message=>errors.push(message)});
  const flush=()=>new Promise(r=>setImmediate(r));
  const tick=async()=>{for(const fn of timers)fn();await flush();};
  const packet=async(sn,q,flags={})=>{slots.get(sn)?.(q,receipt(now,{connectionEpoch:epoch,...flags})); await flush();};
  const q={'sysEnergyStreamReport-pvPwr':600};
  await device.onInit();
  return {
    device, slots, tick, packet, values, store, errors, timers, overlap, q,
    advance(ms) { now += ms; }, reconnect() { epoch++; }, route(sn) { main = sn; },
  };
}

for (const gap of [60000, 300000]) {
  test('system Solar requires fresh PV after a ' + gap / 1000 + 's topology lookup outage', async t => {
    const r = await systemRig(t);
    t.after(() => r.device.onUninit());
    const evidence = () => r.device.getSystemSolarDiagnostics();
    const stale = r.slots.get(A);
    assert.equal(evidence().lastPvAgeSec, null);
    await r.packet(A, r.q);
    r.advance(30000);
    await r.packet(A, { sysEnergyStreamReport: { bpPwr: 500 } });
    assert.equal(evidence().lastPvAgeSec, 30);
    r.route(null);
    r.advance(30000);
    await r.tick();
    assert.equal(r.errors.length, 1);
    assert.equal(r.values.measure_power, null);
    assert.equal(r.device.available, false);
    assert.deepEqual(evidence(), { listenerRegistered: false, sourceCheckAgeSec: null, lastPvAgeSec: null });
    r.advance(gap);
    r.route(A);
    await r.tick();
    assert.equal(evidence().listenerRegistered, true);
    stale(r.q, receipt(Date.now()));
    await r.packet(A, r.q, { retained: true });
    await r.packet(A, r.q, { duplicate: true });
    assert.equal(r.values.measure_power, null);
    assert.equal(evidence().lastPvAgeSec, null);
    await r.packet(A, { 'sysEnergyStreamReport-pvPwr': 0 });
    assert.equal(r.values.measure_power, 0);
    assert.equal(r.device.available, true);
    assert.equal(evidence().lastPvAgeSec, 0);
    assert.equal(r.values.meter_power, 0.5);
    r.advance(60000);
    await r.tick();
    await r.packet(A, r.q);
    assert.equal(r.values.meter_power, 0.505);
    assert.equal(r.slots.size, 1);
  });
}

test('one Energy projection survives mixed system reports, relays, overlaps, gaps and relinking', async t => {
  const { device, slots, tick, packet, values, store, errors, timers, overlap, q, advance, reconnect, route } = await systemRig(t);
  try {
    assert.deepEqual([...slots.keys()],[A]);
    await packet(A,q); advance(30000); await packet(B,q);
    await packet(A,{powGetPv:450}); await packet(A,q,{duplicate:true}); await packet(A,q,{retained:true});
    assert.equal(values.meter_power,0.5);
    advance(30000); await tick(); await packet(A,{sysEnergyStreamReport:{pvPwr:600}});
    assert.equal(values.measure_power,600); assert.equal(values.meter_power,0.51);
    reconnect(); advance(10000); await packet(A,q); assert.equal(values.meter_power,0.51);
    advance(180000); await tick(); assert.equal(values.measure_power,null);
    await packet(A,q); assert.equal(values.meter_power,0.51);
    overlap.push({getData:()=>({sn:GEN1}),getStoreValue:()=>undefined});
    advance(10000); await packet(A,q); assert.equal(values.measure_power,null); assert.equal(slots.size,0);
    overlap.pop(); route(B); advance(60000); await tick(); assert.equal(slots.size,0);
    assert.equal(values.meter_power,0.51);
  } finally { await device.onUninit(); }
  assert.deepEqual(errors, []);
  assert.equal(store.solarGeneration.wh,510); assert.equal(timers.size,0);
});

test('a sole legacy tile can change source in place without counting the handoff interval or importing other history', async t => {
  const r = await solarRig(t,{keys:true,peers:[A,B]});
  const device = r.device;
  t.mock.method(require('node:perf_hooks').performance, 'now', () => Date.now());
  const identities = [];
  const existing = {getData:()=>({sn:B}),getStoreValue:()=>undefined};
  r.device.homey.drivers = { getDriver: id=>({getDevices:()=>id==='stream_5000_solar'?[device,...identities]:[]}) };
  // Solar rig uses B as the linked main. Replace its lookup with the whole-system contract.
  require('../.homeybuild/lib/pairing').clientFromSettings.mock.mockImplementation(()=>({getMainSn: async()=>B}));
  let report;
  device.homey.app.subscribeRealtime=async (sn,fn)=>{assert.equal(sn,B);report=fn;return true;};
  device.homey.app.unsubscribeRealtime=()=>{report=undefined;};
  await r.send(B); r.advance(60000); await r.send(B);
  const saved=r.values.meter_power;
  assert.equal(saved,0.004);
  identities.push(existing);
  await assert.rejects(device.reviewSystemSolar());
  await assert.rejects(device.adoptSystemSolar());
  assert.equal(r.store.solarSystemMain,undefined); assert.equal(r.values.meter_power,saved);
  identities.pop();
  const id=device.getData();
  await device.adoptSystemSolar(await device.reviewSystemSolar());
  assert.deepEqual(device.getData(),id); assert.equal(r.store.solarSystemMain,B);
  assert.equal(r.values.meter_power,saved); assert.equal(r.values.measure_power,null);
  r.advance(10000); await r.send(B,A,1000); assert.equal(r.values.measure_power,null);
  report({sysEnergyStreamReport:{pvPwr:850}},receipt(Date.now()));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(r.values.measure_power,850); assert.equal(r.values.meter_power,saved);
  await device.onUninit(); assert.equal(r.store.solarGeneration.wh,4);
});

test('both Solar entry screens explain what happens to the counter, Insights and Flows before choosing a device', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  for (const page of ['stream_solar/pair/credentials.html', 'stream_5000_solar/pair/connection_info.html']) {
    const html = read('drivers/' + page);
    assert.ok(html.indexOf('data-i18n="solar5000.keepHistory"') >= 0);
    assert.ok(html.indexOf('solar5000.keepHistory') < html.indexOf('<button'));
  }
  for (const lang of ['en', 'de', 'nl']) {
    const copy = JSON.parse(read('locales/' + lang + '.json')).solar5000;
    for (const term of ['kWh', 'Insights', 'Flows', copy.upgrade]) assert.ok(copy.keepHistory.includes(term));
    assert.match(copy.occupied, /__main__/);
    assert.match(copy.occupied, /__tiles__/);
  }
});

test('Solar pairing identifies the tile on its verified system and offers only applicable history-preserving options', async t => {
  const Driver = loadDriver('driver');
  const driver = new Driver();
  const handlers = new Map();
  const office = 'ES21TESTOFFICE';
  let devices = [];
  let separate = false;
  const client = { getSession: async () => session, getDeviceList: async () => inventory(...(separate ? [A, B, office] : [A, B])) };
  const copy = require('../locales/en.json').solar5000;
  driver.homey = { __: (key, tags = {}) => (copy[key.split('.')[1]] || key).replace(/__(\w+)__/g, (_, name) => tags[name]),
    settings: { get: () => 'test' },
    drivers: { getDriver: id => ({ getDevices: () => devices.filter(d => d.driver === id) }) } };
  t.mock.method(require('../.homeybuild/lib/pairing'), 'clientFromSettings', () => ({ getMainSn: async sn => sn === office ? office : B }));
  t.mock.method(auth, 'registerAppAuthHandlers', () => ({ getClient: () => client }));
  await driver.onPair({ setHandler: (key, fn) => handlers.set(key, fn) });
  const tile = (type, label, store = {}) => ({ driver: type, getName: () => label, getData: () => ({ sn: A }), getStoreValue: key => store[key] });
  const original = { ...tile('stream_solar', 'Roof panels'), reviewLinkedSource() { assert.fail('pairing must never perform Repair'); } };
  const cases = [
    [[original], copy.originalRepair],
    [[tile('stream_solar', 'Old Solar')], copy.reviewContributors],
    [[tile('stream_5000_solar', 'Old unit')], copy.unitRepair],
    [[tile('stream_5000_solar', 'House array', { solarSystemMain: B })], copy.wholeSystem],
    [[tile('stream_solar', 'Converted roof', { originalSolarBinding: { main: B } })], copy.wholeSystem],
    [[tile('stream_5000_solar', 'Relinked array', { solarSystemMain: office })], copy.reviewContributors],
    [[tile('stream_solar', 'Relinked roof', { originalSolarBinding: { main: office } })], copy.reviewContributors],
    [[tile('stream_micro', 'Balcony')], copy.reviewContributors],
    [[original, tile('stream_micro', 'Balcony')], copy.reviewContributors],
  ];
  for (const [occupied, hint] of cases) {
    devices = occupied;
    await assert.rejects(handlers.get('list_devices')(), error => {
      assert.ok(error.message.includes(B.slice(-4)));
      assert.ok(!error.message.includes(B));
      for (const d of devices) assert.ok(error.message.includes(d.getName()));
      assert.ok(error.message.endsWith(hint));
      return true;
    });
  }
  separate = true;
  assert.deepEqual((await handlers.get('list_devices')()).map(d => d.data.sn), [office]);
});

test('a paired system exposes only current verified Solar evidence without changing counters, including member-only PV', async t => {
  const r = await systemRig(t);
  t.after(() => r.device.onUninit());
  const read = address => r.device.getSolarComparison(address, Date.now());
  assert.equal(read(A), null);
  await r.packet(A, r.q);
  const a = read(A);
  assert.equal(a.watts, 600);
  assert.equal(read(B).scope, a.scope);
  assert.equal(read('ES21OTHER'), null);
  r.advance(60000); await r.tick(); await r.packet(A, r.q);
  const before = JSON.stringify([r.values, r.store]);
  assert.equal(read(B).coveredMs, 60000);
  assert.equal(read(B).tileKwh, 0.51);
  assert.equal(read(B).samples, 2);
  assert.equal(read(B).scope, a.scope);
  assert.equal(JSON.stringify([r.values, r.store]), before);
  r.route(B); r.advance(60000); await r.tick();
  assert.equal(read(A), null);
  assert.equal(read(B), null);
  assert.equal(r.values.meter_power, 0.51);
});

test('a split under the same main pauses Solar and recovery requires the original membership or Repair', async t => {
  const members = [A, B, GEN1];
  const r = await systemRig(t, members);
  t.after(() => r.device.onUninit());
  await r.packet(A, r.q);
  r.advance(59000);
  await r.packet(A, r.q);
  const before = r.device.generation.wh;
  const sample = r.device.getSolarComparison(A, Date.now());
  assert.ok(sample);
  members.splice(1, 1);
  r.advance(1000); await r.tick();
  assert.equal(r.device.systemCheck, undefined);
  assert.equal(r.device.solarRouteStatus(), 'changed');
  const projected = r.values.measure_power;
  const reused = r.device.getSolarComparison(A, Date.now());
  r.advance(10000); await r.packet(A, { 'sysEnergyStreamReport-pvPwr': 1200 });
  const after = r.device.generation.wh;
  assert.deepEqual({ projected, reused: !!reused, gainedWh: after - before }, { projected: null, reused: false, gainedWh: 0 });
  r.advance(3000); await r.packet(A, { 'sysEnergyStreamReport-pvPwr': 1200 });
  assert.equal(r.device.generation.wh, before);
  members.push(B);
  r.advance(60000); await r.tick();
  await r.packet(A, r.q);
  assert.equal(r.device.generation.wh, before);
  r.advance(6000); await r.packet(A,r.q);
  assert.equal(r.device.generation.wh, before + 1);
  assert.notEqual(r.device.getSolarComparison(A, Date.now()).scope, sample.scope);
});

test('whole-system Solar retains its interval and subscription when the inventory is only reordered', async t => {
  const members = [A, B, GEN1];
  const r = await systemRig(t, members);
  t.after(() => r.device.onUninit());
  await r.packet(A, r.q);
  const scope = r.device.getSolarComparison(A, Date.now()).scope;
  const subscribed = r.slots.get(A);
  members.reverse();
  r.advance(60000); await r.tick();
  await r.packet(A, r.q);
  assert.equal(r.device.getSolarComparison(B, Date.now()).scope, scope);
  assert.equal(r.slots.get(A), subscribed);
  assert.equal(r.device.generation.wh, 510);
});

test('whole-system solar automation counts each published delta once and resets continuity on reconnect', async t => {
  const r = await systemRig(t);
  t.after(() => r.device.onUninit());
  r.device.homey.clock = { getTimezone: () => 'Europe/London' };
  const view = () => r.device.energyWatch.view(Date.now());
  await r.packet(A, r.q);
  const first = view();
  assert.equal(first.solar.value, 600);
  assert.equal(first.today.value, 0);
  r.advance(30000);
  await r.packet(A, r.q);
  assert.equal(view().today.value, .005);
  assert.equal(view().today.value, .005);
  await r.packet(B, r.q);
  assert.equal(view().today.value, .005);
  r.reconnect(); r.advance(1000);
  await r.packet(A, r.q);
  assert.notEqual(view().solar.companion, first.solar.companion);
  assert.equal(view().today.value, .005);
  r.advance(1000);
  await r.packet(A, {'sysEnergyStreamReport-pvPwr': 0});
  assert.equal(view().solar.value, 0);
  r.route(null); r.advance(60000); await r.tick();
  assert.equal(view().solar, undefined);
});

test('member solar across midnight counts one relay and no expired interval even after a failed projection', async t => {
  const r = await solarRig(t);
  r.advance(86400000 - 10000 - 100000);
  await r.tick();
  const publish = r.device.setCapabilityValue;
  let fail = true;
  r.device.setCapabilityValue = async (id,value) => {
    if (id === 'meter_power' && value > 0 && fail) {
      fail = false;
      throw Error('synthetic publication interruption');
    }
    return publish(id,value);
  };
  await r.send(B,A,300);
  await r.send(A,A,300);
  r.advance(10000);
  await r.send(B,A,600);
  assert.equal(fail,false);
  r.advance(100);
  await r.send(A,A,600);
  r.advance(29900);
  await r.send(B,A,600);
  // Trapezoid 450 W for 10 s, then 600 W for 30 s. The echo contributes nothing.
  assert.equal(r.values.meter_power,0.00625);
  r.advance(180000);
  await r.tick();
  assert.equal(r.values.measure_power,null);
  assert.equal(r.values.meter_power,0.00625);
  await r.send(B,A,120);
  assert.equal(r.values.measure_power,120);
  assert.equal(r.values.meter_power,0.00625);
  assert.equal(r.device.available,true);
});

test('two stable lookups follow a replacement main without rewriting the paired tile or bridging energy', async t=>{
  const r=await systemRig(t);
  t.after(()=>r.device.onUninit());
  await r.packet(A,r.q);
  const late=r.slots.get(A), membership=r.store.solarMembershipV1;
  r.route(B);r.advance(60000);await r.tick();
  assert.equal(r.slots.size,0);
  assert.equal(r.device.solarRouteStatus(),'confirming');
  r.advance(60000);await r.tick();
  assert.deepEqual([...r.slots.keys()],[B]);
  assert.equal(r.device.verifiedReporter(A,A,Date.now()),B);
  assert.equal(r.device.verifiedReporter('OFFICE',A,Date.now()),undefined);
  assert.equal(r.device.solarRouteStatus(),'waitingPv');
  await r.packet(B,r.q);
  assert.equal(r.values.meter_power,0.5);
  assert.equal(r.device.solarRouteStatus(),'switched');
  r.advance(30000);
  late({'sysEnergyStreamReport-pvPwr':5000},receipt(Date.now()));
  await r.packet(B,r.q,{duplicate:true});
  assert.equal(r.values.meter_power,0.5);
  await r.packet(B,r.q);
  assert.equal(r.values.meter_power,0.505);
  assert.equal(r.store.solarSystemMain,A);
  assert.equal(r.store.solarMembershipV1,membership);
  assert.equal(r.device.getData().sn,A);
});

test('an original member leaving or another joining cannot drag the 5000 Solar counter to a new system',async t=>{
  const members=[A,B,GEN1],r=await systemRig(t,members);
  t.after(()=>r.device.onUninit());
  await r.packet(A,r.q);
  members.pop();
  r.advance(60000);await r.tick();
  assert.equal(r.device.solarRouteStatus(),'changed');
  members.push('ES21SYNTHETIC999');
  r.route(B);
  for(let i=0;i<3;i++){r.advance(60000);await r.tick();await r.packet(B,r.q);}
  assert.equal(r.slots.size,0);
  assert.equal(r.values.meter_power,0.5);
});

test('verified independent local watts warn once for persistent zero, clear on generation and never supply energy',async t=>{
  const r=await systemRig(t);
  t.after(()=>r.device.onUninit());
  const epoch={}, warnings=[];
  let reference=149;
  const battery={localSolarReference:main=>main===A?{at:Date.now(),watts:reference,epoch}:null};
  const original=r.device.homey.drivers.getDriver;
  r.device.homey.drivers.getDriver=id=>id==='stream_5000_system'?{getDevices:()=>[battery]}:original(id);
  r.device.setWarning=async msg=>warnings.push(msg);
  r.device.unsetWarning=async()=>warnings.push('cleared');
  async function cycle(n){
    for(let i=0;i<n;i++){
      r.advance(10000);await r.tick();await r.packet(A,{'sysEnergyStreamReport-pvPwr':0});
    }
  }
  await cycle(12);assert.deepEqual(warnings,[]);
  await cycle(6);assert.deepEqual(warnings,['solar5000.disagreement']);
  assert.equal(r.device.solarRouteStatus(),'disagreement');
  assert.equal(r.values.meter_power,0.5);
  reference=0;await cycle(1);
  assert.deepEqual(warnings,['solar5000.disagreement','cleared']);
  assert.equal(r.device.solarRouteStatus(),'zero');
  reference=150;await cycle(8);r.reconnect();await cycle(8);
  assert.equal(warnings.length,2);
  await cycle(6);assert.equal(warnings.length,3);
  r.advance(10000);await r.packet(A,r.q);
  assert.equal(warnings.at(-1),'cleared');
});

test('system Solar retains a late higher total across a blank and requires a new power anchor', async t => {
  const r = await systemRig(t);
  try {
    await r.packet(A,r.q);
    r.advance(10000);
    r.values.meter_power = 0.75;
    await r.tick();
    r.values.meter_power = null;
    await r.tick();
    assert.equal(r.values.meter_power, 0.75);
    assert.equal(r.values.measure_power, 600);
    assert.equal(r.device.getAvailable(), true);
    assert.equal(r.device.getSolarComparison(A,Date.now()),null);
    r.advance(10000); await r.packet(A,r.q);
    assert.equal(r.values.meter_power, 0.75);
    r.advance(30000); await r.packet(A,r.q);
    assert.equal(r.values.meter_power, 0.755);
  } finally { await r.device.onUninit(); }
  assert.equal(r.store.solarGeneration.wh, 755);
});

test('a late Solar floor smaller than the next interval is seen before the new PV sample is integrated', async t => {
  const r = await systemRig(t);
  t.after(() => r.device.onUninit());
  await r.packet(A,r.q);
  const first = r.device.getSolarComparison(A,Date.now());
  r.values.meter_power = 0.501;
  r.advance(30000);
  await r.packet(A,r.q);
  assert.equal(r.values.meter_power,0.501);
  const anchored = r.device.getSolarComparison(A,Date.now());
  assert.notEqual(first.epoch,anchored.epoch);
  assert.equal(anchored.coveredMs,0);
  r.advance(30000);
  await r.packet(A,r.q);
  assert.equal(r.values.meter_power,0.506);
});

test('a restored Solar tile neither invites a relayed duplicate nor renews the power lifetime', () => {
  const g = new SolarGeneration(500);
  assert.equal(g.observe(A,600,receipt(1000),1000),true);
  const epoch = g.automationSession();
  assert.equal(g.retainFloor(0.501),true);
  assert.equal(g.observe(B,1200,receipt(2000),2000),false);
  assert.equal(g.power(3000),600);
  assert.equal(g.comparison(A,3000),null);
  assert.equal(g.observe(A,600,receipt(31000),31000),true);
  assert.equal(g.wh,501);
  assert.notEqual(g.automationSession(),epoch);
  assert.equal(g.observe(A,600,receipt(61000),61000),true);
  assert.equal(g.wh,506);
  assert.equal(g.retainFloor(0.507),true);
  assert.equal(g.power(241000),null);
});

test('Solar rejects an unreadable tile on receipt and does not fill its missing interval', async t => {
  const r = await systemRig(t);
  t.after(() => r.device.onUninit());
  await r.packet(A,r.q);
  const read = r.device.getCapabilityValue;
  r.device.getCapabilityValue = k => {
    if (k === 'meter_power') throw Error('synthetic read failure');
    return read(k);
  };
  r.advance(30000); await r.packet(A,r.q);
  r.device.getCapabilityValue = read;
  r.advance(30000); await r.packet(A,r.q);
  assert.equal(r.values.meter_power,0.5);
  assert.equal(r.values.measure_power,600);
});

test('system Solar never fills a blank with zero before a verified PV receipt', async t => {
  const r = await systemRig(t, undefined, (store, values) => {
    delete store.solarGeneration; delete values.meter_power;
  });
  t.after(() => r.device.onUninit());
  assert.equal(r.values.meter_power, undefined);
  await r.tick();
  await r.packet(A, {sysEnergyStreamReport:{bpPwr:500}});
  await r.packet(A,r.q,{retained:true});
  assert.equal(r.values.meter_power, undefined);
  assert.equal(r.store.solarGeneration, undefined);
  await r.packet(A, {'sysEnergyStreamReport-pvPwr':0});
  assert.equal(r.values.meter_power, 0);
});

test('system Solar can restore a real zero checkpoint without waiting for daylight', async t => {
  const r = await systemRig(t, undefined, (store, values) => {
    store.solarGeneration.wh = 0; delete values.meter_power;
  });
  t.after(() => r.device.onUninit());
  assert.equal(r.values.meter_power, 0);
});

test('system Solar keeps just the latest pending report at its original receipt time', async t => {
  const r = await systemRig(t, undefined, undefined, async ({ handler, values, advance }) => {
    handler({ 'sysEnergyStreamReport-pvPwr': 800 }, receipt(Date.now()));
    advance(5000);
    handler({ 'sysEnergyStreamReport-pvPwr': 300 }, receipt(Date.now()));
    handler({ 'sysEnergyStreamReport-pvPwr': 500 }, receipt(Date.now() - 1));
    handler({ 'sysEnergyStreamReport-pvPwr': 400 }, receipt(Date.now(), { retained: true }));
    advance(2000);
    await new Promise(setImmediate);
    assert.equal(values.measure_power ?? null, null);
    assert.equal(values.meter_power, 0.5);
    return true;
  });
  t.after(() => r.device.onUninit());
  await r.tick();
  assert.equal(r.values.measure_power, 300);
  assert.equal(r.values.meter_power, 0.5);
  r.advance(10000);
  await r.packet(A, { 'sysEnergyStreamReport-pvPwr': 300 });
  assert.equal(r.values.meter_power, 0.501); // Twelve seconds since the real reading.
});

for (const reason of ['offline', 'failed', 'exception', 'expired', 'retired', 'replaced', 'invalid']) {
  test('system Solar does not revive a pending reading after ' + reason, async t => {
    let handler;
    let current = true;
    const r = await systemRig(t, undefined, undefined, async request => {
      handler = request.handler;
      handler({ 'sysEnergyStreamReport-pvPwr': 300 }, receipt(Date.now(), { isCurrent: () => current }));
      if (reason === 'offline') request.offline(false);
      if (reason === 'failed') return false;
      if (reason === 'exception') throw Error('registration failed');
      if (reason === 'retired') current = false;
      if (reason === 'expired') request.advance(180000);
      if (reason === 'replaced') request.settings.emit('set', 'appAuthHost');
      if (reason === 'invalid') {
        request.advance(1);
        handler({ 'sysEnergyStreamReport-pvPwr': -1 }, receipt(Date.now()));
      }
      return true;
    });
    t.after(() => r.device.onUninit());
    await new Promise(setImmediate);
    if (['failed', 'exception', 'replaced'].includes(reason)) {
      assert.equal(r.slots.size, 0);
      handler({ 'sysEnergyStreamReport-pvPwr': 900 }, receipt(Date.now()));
      await new Promise(setImmediate);
    }
    assert.equal(r.values.measure_power ?? null, null);
    assert.equal(r.values.meter_power, 0.5);
  });
}

test('Solar does not accept a broken clock or let it destroy the last valid anchor', () => {
  const g = new SolarGeneration(30);
  assert.equal(g.observe(A, 600, receipt(10000), 10000), true);
  assert.equal(g.observe(A, 600, receipt(11000, { receivedMonoMs: NaN }), 11000), false);
  assert.equal(g.observe(A, 600, receipt(11000), NaN), false);
  assert.equal(g.observe(A, 600, receipt(16000), 16000), true);
  assert.equal(g.wh, 31);
  assert.equal(g.power(NaN), null);
});

test('member Solar 300 W for half an hour credits 150 Wh once with relay duplicates and readback proof',async t=>{
  const r=await systemRig(t,[A,B]);
  t.after(()=>r.device.onUninit());
  const start=r.values.meter_power;
  const total={'sysEnergyStreamReport-pvPwr':300};
  for(let minute=0;minute<=30;minute++) {
    if(minute) {r.advance(60000);await r.tick();}
    await r.packet(B,total);
    await r.packet(A,total);
    await r.packet(A,total,{duplicate:true});
  }
  assert.ok(Math.abs((r.values.meter_power-start)*1000-150)<1e-8);
  const data=r.device.settingsSolar(Date.now());
  assert.equal(data.main,A);
  assert.equal(data.members.length,2);
  assert.equal(data.progress.status,'generating');
  assert.equal(data.progress.durationMs,60000);
  assert.equal(data.progress.confirmedSec,0);
  assert.equal(data.progress.creditSec,0);
  assert.equal(r.slots.size,1);
});

test('legacy physical Solar refuses changed membership after review without touching history',async t=>{
  const r=await solarRig(t,{keys:true,peers:[A,B]});
  t.after(()=>r.device.onUninit());
  const d=r.device;
  d.homey.drivers={getDriver: id=>({getDevices:()=>id==='stream_5000_solar'?[d]:[]})};
  require('../.homeybuild/lib/pairing').clientFromSettings.mock.mockImplementation(()=>({getMainSn:async()=>B}));
  const proposal=await d.reviewSystemSolar();
  assert.equal(proposal.count,2);
  const before=structuredClone(r.store);
  await assert.rejects(d.adoptSystemSolar({...proposal,membership:'old'}));
  assert.deepEqual(r.store,before);
});

test('5000 Repair requires a single fresh server-side coverage review, even across failed or disconnected sessions',async t=>{
  const Driver=loadDriver('driver'), driver=new Driver();
  let now=10000, changed=0;
  t.mock.method(Date,'now',()=>now);
  const events={};
  driver.homey={__:key=>key,settings:{get:()=>undefined}};
  const device={reviewSystemSolar:async()=>({main:A,count:2,originals:1,membership:'PRIVATE',revision:1,key:'PRIVATE',at:now}),
    adoptSystemSolar:async selection=>{assert.equal(selection.main,A);changed++;}};
  await driver.onRepair({setHandler:(k,fn)=>{events[k]=fn;}},device);
  await assert.rejects(events.use_system_solar({main:B}));
  assert.deepEqual(await events.review_system_solar(),{suffix:A.slice(-4),count:2,originals:1});
  assert.equal(changed,0);
  now+=60000;
  await assert.rejects(events.use_system_solar());
  await events.review_system_solar();
  await events.use_system_solar({main:B});
  await assert.rejects(events.use_system_solar());
  await events.review_system_solar();
  await events.disconnect();
  await assert.rejects(events.use_system_solar());
  assert.equal(changed,1);
});

test('both reporters deliver the same member PV at different times, without creating a second interval',()=>{
  const meter=new SolarGeneration(710);
  for(let i=0;i<=60;i++){
    const at=50000+i*30000;
    assert.equal(meter.observe(B,300,receipt(at),at),true);
    assert.equal(meter.observe(A,300,receipt(at+2000),at+2000),false);
    assert.equal(meter.progress.snapshot(at+2000,180000).receiptSec,2);
  }
  assert.equal(meter.wh,860);
  assert.equal(meter.comparison(B,1850000).coveredMs,1800000);
  assert.equal(meter.comparison(A,1850000),null);
});

for (const source of ['startup', 'late', 'idle', 'unknown']) {
  test('system Solar checkpoints only real zero evidence from ' + source, async t => {
    const r = await systemRig(t, undefined, (store, values) => {
      delete store.solarGeneration;
      delete values.meter_power;
      if (source === 'startup') values.meter_power = 0;
    });
    try {
      if (source === 'late') r.values.meter_power = 0;
      await r.tick();
      if (source === 'idle') await r.packet(A, {'sysEnergyStreamReport-pvPwr':0});
    } finally { await r.device.onUninit(); }
    assert.deepEqual(r.store.solarGeneration, source === 'unknown' ? undefined : {version:1,sn:A,wh:0});
  });
}

test('the linked Solar system rejects implausible aggregate PV, preserves the checkpoint and resumes at a fresh anchor', async t=>{
  const r=await systemRig(t);
  t.after(()=>r.device.onUninit());
  await r.packet(A,r.q);
  for(const value of [100001,Number.MAX_VALUE]){
    const previous=r.values.meter_power;
    r.advance(30000);
    await r.packet(A,{'sysEnergyStreamReport-pvPwr':value});
    assert.equal(r.values.meter_power,previous,'out-of-range PV cannot raise the cumulative floor');
    assert.equal(r.values.measure_power,null);
    r.advance(30000);await r.tick();await r.packet(A,r.q);
    assert.equal(r.values.meter_power,previous,'next report anchors without filling the gap');
    r.advance(30000);await r.tick();r.advance(30000);await r.tick();await r.packet(A,r.q);
    assert.equal(Math.round((r.values.meter_power-previous)*1000),10);
  }
});

test('both main families use the system sanity envelope, retaining true zero and the independent per-unit limit',()=>{
  const {systemSolarWatts}=require('../.homeybuild/lib/stream5000SolarSystems');
  for(const [main,report] of [[A,v=>({sysEnergyStreamReport:{pvPwr:v}})],
    [A,v=>({'sysEnergyStreamReport-pvPwr':v})],[GEN1,v=>({powGetPvSum:v})]]){
    for(const v of [0,720,100000])assert.equal(systemSolarWatts(main,report(v)),v);
    for(const v of [100000.01,1e40])assert.equal(systemSolarWatts(main,report(v)),null);
  }
});
