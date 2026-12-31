'use strict';
const test = require('node:test'); const assert = require('node:assert/strict'); const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { varint, scalar } = require('./helpers/dualCtSynthetic');
const { DualCtHomeyEnergyContext } = require('../.homeybuild/lib/dualCtHomeyEnergyContext');
const { makeDualCtEnergyCheckpoint, DUAL_CT_ENERGY_CHECKPOINT_KEY } = require('../.homeybuild/lib/dualCtEnergyCheckpoint');
const { dualCtGridBinding } = require('../.homeybuild/lib/dualCtGridEnergySource');
const { dualCtAccountBinding } = require('../.homeybuild/lib/dualCtPreviewPairing');
const { DualCtMonitor } = require('../.homeybuild/lib/dualCtMonitor');
const sn = 'DUALCTSYNTHETIC01'; const account = { host: 'https://api.ecoflow.com', userId: 'synthetic' };
const identity = { productType: 421, firmware: 'synthetic.1' };
const contract = { id: 'synthetic_contract', ...identity, channel: 'ct1', bank: 'A', unit: 'W', importSign: 'positive',
  timing: 'verified_live_receipt_estimate', encoding: 'explicit_zero', liveFreshnessValidated: true };
const binding = dualCtGridBinding({ account: dualCtAccountBinding(account), device: sn, grid: 'homey_property_grid', session: 'one' }, contract);
const nested = (f, bytes) => Buffer.concat([varint(f * 8 + 2), varint(bytes.length), bytes]);
const int = (f, n) => Buffer.concat([varint(f * 8), varint(n)]);
let sequence = 0;
const payload = (watts, explicitEncoding = true, packetSequence = ++sequence) => nested(1, Buffer.concat([nested(1, Buffer.concat([[962, watts], [963, 0], [772, 0], [515, watts],
  [991, 900000], [992, 900000], [993, 900000]].map(([f, n]) => scalar(f, n)))), ...(explicitEncoding ? [int(6, 0)] : []), int(8, 254), int(9, 21), int(14, packetSequence)]));
class Device {
  constructor() {
    this.values = new Map([['measure_power', 99], ['meter_power.imported', null], ['meter_power.exported', null]]);
    this.store = new Map(Object.entries({ dualCtEnergyConsent: 1, dualCtEnergySourceBinding: binding,
      dualCtEnergyAccountBinding: dualCtAccountBinding(account), dualCtEnergyGrid: 'homey_property_grid' }));
    this.capOptions = new Map(); this.displaySettings = {};
    this.writes = []; this.timers = new Map(); this.subscriptions = []; this.detached = [];
    const settings = new EventEmitter(); settings.get = () => null;
    const deliveries = new Map();
    this.homey = { settings, __: () => 'Energy source unavailable',
      app: { subscribeAppRealtime: async (_sn, handler) => { const delivered = (payload, topic, metadata = { receivedAt: Date.now(), receivedMonoMs: Date.now(), retained: false, duplicate: false }) => handler(payload, topic, metadata); deliveries.set(handler, delivered); this.subscriptions.push(delivered); return true; },
        unsubscribeAppRealtime: (_sn, handler) => this.detached.push(deliveries.get(handler) || handler) },
      setInterval: (fn, ms) => { const id = Symbol(); this.timers.set(id, { fn, ms, interval: true }); return id; },
      clearInterval: id => this.timers.delete(id), setTimeout: (fn, ms) => { const id = Symbol(); this.timers.set(id, { fn, ms, interval: false }); return id; },
      clearTimeout: id => this.timers.delete(id) };
  }
  getData() { return { sn }; }
  getCapabilityValue(key) { return this.values.get(key); }
  getStoreValue(key) { return this.store.get(key); }
  async setStoreValue(key, value) { this.writes.push(['store', key]); this.store.set(key, value); }
  async setCapabilityValue(id, value) { this.writes.push(['cap', id, value]); this.values.set(id, value); }
  hasCapability(id) { return this.values.has(id); }
  async addCapability(id) { this.values.set(id, null); }
  getCapabilityOptions(id) { return this.capOptions.get(id); }
  getSetting(id) { return this.displaySettings[id]; }
  async setSettings(values) { Object.assign(this.displaySettings, values); }
  async setCapabilityOptions(id, options) { this.capOptions.set(id, options); }
  async setEnergy(value) { this.writes.push(['energy', value]); }
  async setUnavailable() { this.available = false; }
  async setAvailable() { this.available = true; }
}
const originalLoad = Module._load;
let Driver;
let PhysicalUnit;
try { Module._load = function (name, ...args) { return name === 'homey' ? { Device } : originalLoad.call(this, name, ...args); };
  PhysicalUnit = require('../.homeybuild/lib/Stream5000UnitDevice').Stream5000PhysicalUnitDevice;
  Driver = require('../.homeybuild/drivers/smartmeter_dual_ct_energy/device');
} finally { Module._load = originalLoad; }
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
function enabled(device, selectedContract = contract, readFirmware = async () => identity.firmware) {
  const { sn } = device.getData();
  device.energyDependencies = () => ({ enabled: () => true, resolve: selectedContract === null ? require('../.homeybuild/lib/dualCtGridEnergySource').resolveDualCtGridEnergyContract : () => selectedContract,
    context: () => new DualCtHomeyEnergyContext({ homey: device.homey, sn, now: Date.now,
      client: () => ({ getSession: async () => account, getDeviceList: async () => [{ sn, shared: false, modelCodes: [{ field: 'productType', code: 421 }] }] }),
      readFirmware, reader: async () => ({ list: async () => ({}), close() {} }) }) });
}
function enabledCommunity(device) {
  const { DualCtCommunityTrial } = require('../.homeybuild/lib/dualCtCommunityTrial');
  const prod = { productType: 421, firmware: '1.0.0.41' }; const trial = new DualCtCommunityTrial(Date.now);
  trial.refresh({ account: dualCtAccountBinding(account), device: sn, grid: 'homey_property_grid', identity: prod, identityObservedAt: Date.now(), owned: true });
  device.store.set('dualCtEnergyMode', 'three_phase_community');
  device.store.set('dualCtEnergySourceBinding', dualCtGridBinding({ account: dualCtAccountBinding(account), device: sn, grid: 'homey_property_grid', session: 'one' }, trial.resolve(prod)));
  device.energyDependencies = () => ({ enabled: () => true, resolve: () => { throw Error('legacy resolver must not admit trial'); },
    context: () => new DualCtHomeyEnergyContext({ homey: device.homey, sn, communityThreePhase: true, now: Date.now,
      client: () => ({ getSession: async () => account, getDeviceList: async () => [{ sn, shared: false, modelCodes: [{ field: 'productType', code: 421 }] }] }),
      readFirmware: async () => prod.firmware, reader: async () => ({ list: async () => ({}), close() {} }) }) });
}
function optionalDetailsHarness() {
  const { DualCtEnergyDetails } = require('../.homeybuild/lib/dualCtEnergyDetails');
  const { DUAL_CT_ENERGY_DETAIL_CAPABILITIES } = require('../.homeybuild/lib/dualCtDisplaySettings');
  let now = 1000;
  const values = new Map(DUAL_CT_ENERGY_DETAIL_CAPABILITIES.map(id => [id, null]));
  const calls = [];
  const port = {
    hasCapability: id => values.has(id), getCapabilityValue: id => values.get(id),
    setCapabilityValue: async (id, value) => { calls.push([id, value]); values.set(id, value); },
  };
  const details = new DualCtEnergyDetails(port, () => now);
  const scope = { account: 'synthetic', device: sn, session: 'optional' };
  details.start(scope);
  return { details, port, values, calls, scope, now: value => { now = value; },
    observe(fields) {
      const bytes = nested(1, Buffer.concat([nested(1, Buffer.concat(fields.map(([f, v]) => scalar(f, v)))),
        int(6, 0), int(8, 254), int(9, 21)]));
      details.observe(bytes, `/app/device/property/${sn}`,
        { receivedAt: now, receivedMonoMs: now, retained: false, duplicate: false }, now);
    } };
}
function deferredSdk() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('follow-on optional partial-field expiry bypasses a held sibling SDK write and isolates clear failures', async () => {
  const h = optionalDetailsHarness();
  h.observe([[962, 100], [956, 230], [957, 230]]); await h.details.render();
  const entered = deferredSdk(); const release = deferredSdk(); const write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'dual_ct_preview_power.a_p1' && value === 200) { entered.resolve(); await release.promise; }
    return write(id, value);
  };
  h.now(2000); h.observe([[962, 200]]); await entered.promise;
  h.now(91000); h.observe([[957, 240]]); const expired = h.details.render();
  try {
    await settle();
    assert.equal(h.values.get('dual_ct_preview_voltage.a_p1'), null);
    assert.equal(h.values.get('dual_ct_preview_voltage.a_p2'), 240);
    const before = h.calls.length;
    for (let i = 0; i < 100; i++) h.details.render();
    await settle();
    assert.equal(h.calls.length, before, 'held slots coalesce repeated ticks');
  } finally { release.resolve(); await expired; await h.details.stop(); }
});

test('follow-on optional rejected early clear cannot skip later expired fields', async () => {
  const h = optionalDetailsHarness(); h.observe([[962, 100], [956, 230]]); await h.details.render();
  const write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'dual_ct_preview_power.a_p1' && value === null) throw Error('synthetic clear rejection');
    return write(id, value);
  };
  h.now(91000);
  try {
    await h.details.render();
    assert.equal(h.values.get('dual_ct_preview_voltage.a_p1'), null);
  } finally { h.port.setCapabilityValue = write; await h.details.stop(); }
});

test('follow-on optional late own-field expiry and retired completion reconcile without erasing a newer generation', async () => {
  const h = optionalDetailsHarness();
  const entered = deferredSdk(); const release = deferredSdk(); const write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'dual_ct_preview_power.a_p1' && value === 100) { entered.resolve(); await release.promise; }
    return write(id, value);
  };
  h.observe([[962, 100]]); await entered.promise;
  h.now(91000); const expired = h.details.render();
  try {
    release.resolve(); await expired; await settle();
    assert.equal(h.values.get('dual_ct_preview_power.a_p1'), null);
    h.details.start({ ...h.scope, session: 'new' });
    h.now(92000); h.observe([[962, 300]]); await h.details.render(); await settle();
    assert.equal(h.values.get('dual_ct_preview_power.a_p1'), 300);
  } finally { release.resolve(); await expired; await h.details.stop(); }
});

test('follow-on optional stop does not await held value work and corrects its completion against the new generation', async () => {
  const h = optionalDetailsHarness();
  const entered = deferredSdk(); const release = deferredSdk(); const write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'dual_ct_preview_power.a_p1' && value === 100) { entered.resolve(); await release.promise; }
    return write(id, value);
  };
  h.observe([[962, 100]]); await entered.promise;
  let stopped = false;
  const stopping = h.details.stop().then(() => { stopped = true; });
  try {
    await settle(); assert.equal(stopped, true);
    h.details.start({ ...h.scope, session: 'recovered' });
    h.now(2000); h.observe([[962, 300]]);
    release.resolve(); await stopping; await h.details.render(); await settle();
    assert.equal(h.values.get('dual_ct_preview_power.a_p1'), 300);
  } finally { release.resolve(); await stopping; await h.details.stop(); }
});

test('follow-on optional rejected numeric field cannot skip a fresh sibling field', async () => {
  const h = optionalDetailsHarness(); const write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'dual_ct_preview_power.a_p1' && value !== null) throw Error('synthetic numeric rejection');
    return write(id, value);
  };
  h.observe([[962, 100], [956, 230]]);
  try {
    await h.details.render();
    assert.equal(h.values.get('dual_ct_preview_voltage.a_p1'), 230);
  } finally { h.port.setCapabilityValue = write; await h.details.stop(); }
});

test('follow-on optional retired clear completion restores the current generation without another reader or tick', async () => {
  const h = optionalDetailsHarness(); h.observe([[962, 100]]); await h.details.render();
  const entered = deferredSdk(); const release = deferredSdk(); const write = h.port.setCapabilityValue; let block = true;
  h.port.setCapabilityValue = async (id, value) => {
    if (block && id === 'dual_ct_preview_power.a_p1' && value === null) {
      block = false; entered.resolve(); await release.promise;
    }
    return write(id, value);
  };
  h.now(91000); const expired = h.details.render(); await entered.promise;
  const stopped = h.details.stop();
  h.details.start({ ...h.scope, session: 'replacement' });
  h.now(92000); h.observe([[962, 300]]);
  try {
    release.resolve(); await Promise.all([expired, stopped]); await settle();
    assert.equal(h.values.get('dual_ct_preview_power.a_p1'), 300);
  } finally { release.resolve(); await Promise.all([expired, stopped]); await h.details.stop(); }
});

test('follow-on optional held value SDK work cannot gate real driver recovery retry', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d); await d.onInit();
  const handler = d.subscriptions[0];
  handler(payload(3600), `/app/device/property/${sn}`); await settle();
  now += 1000; handler(payload(3600), `/app/device/property/${sn}`); await settle();
  const entered = deferredSdk(); const release = deferredSdk(); const write = d.setCapabilityValue.bind(d); let block = true;
  d.setCapabilityValue = async (id, value) => {
    if (block && id === 'dual_ct_preview_power.a_p1' && value === 7200) {
      block = false; entered.resolve(); await release.promise;
    }
    return write(id, value);
  };
  now += 1000; handler(payload(7200), `/app/device/property/${sn}`); await entered.promise; await settle();
  const saved = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  const recovery = d.recover(d.generation, () => true); await settle();
  try {
    assert.equal(d.adapter, null);
    assert.equal(d.values.get('measure_power'), null);
    assert.equal([...d.timers.values()].some(timer => !timer.interval), true);
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved);
  } finally { release.resolve(); await recovery; await d.onUninit(); }
});

test('follow-on optional held configuration SDK work cannot gate real driver recovery retry', async t => {
  t.mock.method(Date, 'now', () => 1000);
  const d = new Driver(); enabled(d); await d.onInit();
  const entered = deferredSdk(); const release = deferredSdk(); const options = d.setCapabilityOptions.bind(d); let block = true;
  d.setCapabilityOptions = async (id, value) => {
    if (block && id.startsWith('dual_ct_preview_')) { block = false; entered.resolve(); await release.promise; }
    return options(id, value);
  };
  const configuring = d.onSettings({ newSettings: { display_ct1: 'three_phase' }, changedKeys: ['display_ct1'] });
  await entered.promise;
  const recovery = d.recover(d.generation, () => true); await settle();
  try {
    assert.equal([...d.timers.values()].some(timer => !timer.interval), true);
    assert.equal(d.values.get('measure_power'), null);
  } finally { release.resolve(); await Promise.all([configuring, recovery]); await d.onUninit(); }
});

test('sustained hookup keeps one rule reader/listener across recovery and removes it only on shutdown', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d);
  const card = new EventEmitter(); const args = deferredSdk(); let reads = 0;
  card.getArgumentValues = () => { reads++; return args.promise; };
  card.trigger = async () => {};
  d.homey.flow = { getDeviceTriggerCard: id => id === 'smartmeter_grid_power_sustained' ? card : undefined };
  await d.onInit(); await settle();
  const notifications = d.gridNotifications;
  card.emit('update'); card.emit('update'); await settle();
  assert.equal(reads, 1);
  d.singlePhaseFeed.observeTile(now,true,true,{source:'direct',matchesTile:true});
  now+=1000;
  await d.recover(d.generation, () => true);
  assert.equal(d.getDualCtEnergyDiagnostics().reconnect.pending,true);
  assert.equal(d.gridNotifications, notifications);
  assert.equal(card.listenerCount('update'), 1);
  assert.equal(reads, 1);
  args.resolve([]); await settle();
  await d.onUninit(); assert.equal(card.listenerCount('update'), 0);
  await d.onInit(); assert.equal(d.gridNotifications, notifications); assert.equal(card.listenerCount('update'), 1);
  await d.onUninit(); assert.equal(card.listenerCount('update'), 0);
});

test('sustained hookup only emits from owned fresh qualified CT1 samples and rejects queued superseded events', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d);
  const card = new EventEmitter(); const events = [];
  card.getArgumentValues = async () => [{ direction: 'import', watts: 10, seconds: 1, hysteresis: 0, cooldown: 0 }];
  card.trigger = async (device, tokens, state) => { assert.equal(device, d); events.push({ tokens, state }); };
  d.homey.flow = { getDeviceTriggerCard: () => card };
  await d.onInit(); await settle();
  const tick = async () => {
    for (const timer of d.timers.values()) if (timer.interval && timer.ms === 1000) timer.fn();
    await settle();
  };
  try {
    await tick(); assert.equal(events.length, 0);
    const handler = d.subscriptions[0];
    handler(payload(100), `/app/device/property/${sn}`); await settle(); await tick();
    assert.equal(events.length, 0);
    now = 2100; handler(payload(100), `/app/device/property/${sn}`); await settle(); await tick();
    assert.equal(events.length, 1);
    assert.equal(d.gridNotificationEventCurrent(events[0].state.observation), true);
    now = 3100; handler(payload(100), `/app/device/property/${sn}`); await settle();
    assert.equal(d.gridNotificationEventCurrent(events[0].state.observation), false);
    const current = d.adapter.currentPowerObservation(now);
    await d.stop();
    assert.equal(d.gridNotificationEventCurrent(current), false);
  } finally { await d.onUninit(); }
});

async function sustainedContinuityHarness(t, args = {}) {
  let now = 100000; let seq = 0;
  t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d);
  const card = new EventEmitter(); const events = [];
  card.getArgumentValues = async () => [{ direction: 'import', watts: 500, seconds: 3, hysteresis: 100, cooldown: 0, ...args }];
  card.trigger = async (_device, tokens, state) => { events.push({ tokens, state }); };
  d.homey.flow = { getDeviceTriggerCard: () => card };
  await d.onInit(); await settle();
  t.after(() => d.onUninit());
  const deliver = (at, watts, metadata = {}) => {
    now = at;
    const { packetSequence = ++seq, ...delivery } = metadata;
    d.subscriptions.at(-1)(payload(watts, true, packetSequence), `/app/device/property/${sn}`,
      { receivedAt: at, receivedMonoMs: at, retained: false, duplicate: false, connectionEpoch: 1, ...delivery });
  };
  return {
    d, events, deliver,
    sample: async (at, watts, metadata) => { deliver(at, watts, metadata); await settle(); },
    tick: async at => {
      now = at;
      for (const timer of [...d.timers.values()]) if (timer.interval && timer.ms === 1000) timer.fn();
      await settle();
    },
    setNow: at => { now = at; },
  };
}

for (const [label, power] of [['zero', 0], ['entry equality', 500], ['below-entry hysteresis band', 450], ['opposite direction', -600]]) {
  test(`sustained continuity: SDK-qualified ${label} between ticker calls restarts dwell`, async t => {
    const h = await sustainedContinuityHarness(t);
    await h.sample(100000, 600); await h.tick(100000);
    await h.sample(100500, power);
    assert.equal(h.d.values.get('measure_power'), power);
    assert.equal(h.d.adapter.currentPowerObservation(100500).powerW, power);
    await h.sample(100750, 600);
    for (const at of [101000, 102000, 103000]) { await h.sample(at, 600); await h.tick(at); }
    assert.equal(h.events.length, 0, 'the applied interruption cannot be overwritten out of dwell history');
    await h.sample(103750, 600); await h.tick(103750);
    assert.equal(h.events.length, 1);
    assert.equal(h.d.gridNotificationEventCurrent(h.events[0].state.observation), true);
  });
}

for (const [label, rejected, recovered] of [
  ['connection epoch', { connectionEpoch: 2 }, { connectionEpoch: 2 }],
  ['sequence reset', { packetSequence: 0 }, {}],
  ['clock discontinuity', { receivedMonoMs: 99000 }, {}],
]) {
  test(`sustained continuity: ${label} restart withdraws continuity before anchor IO`, async t => {
    const h = await sustainedContinuityHarness(t);
    await h.sample(100000, 600); await h.tick(100000);
    const prior = h.d.adapter.currentPowerObservation(100000);
    const session = h.d.adapter.session;
    const reset = session.resetAnchor.bind(session);
    const entered = deferredSdk(); const release = deferredSdk();
    const ticks = []; const observe = h.d.gridNotifications.tick.bind(h.d.gridNotifications);
    h.d.gridNotifications.tick = (observation, now) => { ticks.push(observation); observe(observation, now); };
    session.resetAnchor = async () => { entered.resolve(); await release.promise; return reset(); };
    h.deliver(100500, 600, rejected); await entered.promise;
    const withdrawnSynchronously = ticks.some(observation => observation === null);
    const lateEventWithdrawnSynchronously = !h.d.gridNotificationEventCurrent(prior);
    release.resolve(); await settle();
    assert.equal(h.d.adapter.currentPowerObservation(100500), null);
    await h.sample(100750, 600, recovered);
    for (const at of [101000, 102000, 103000]) { await h.sample(at, 600, recovered); await h.tick(at); }
    assert.equal(h.events.length, 0, 'the notifier must not bridge the rejected restart packet');
    assert.equal(withdrawnSynchronously, true, 'withdraw notification ownership before awaiting anchor reset');
    assert.equal(lateEventWithdrawnSynchronously, true, 'late event evaluation stays fenced while reset IO is held');
    await h.sample(103750, 600, recovered); await h.tick(103750);
    assert.equal(h.events.length, 1);
    assert.equal(h.d.gridNotificationEventCurrent(h.events[0].state.observation), true);
  });
}

test('sustained continuity: concrete settled zero reaches the observer before a subsequent projection', async t => {
  const h = await sustainedContinuityHarness(t);
  await h.sample(100000, 600); await h.tick(100000);
  const available = h.d.setAvailable.bind(h.d); let replaced = false; let zero = null; let zeroBeforeReplacement = false;
  const observe = h.d.gridNotifications.tick.bind(h.d.gridNotifications);
  h.d.gridNotifications.tick = (observation, now) => {
    if (observation?.powerW === 0) zero = observation;
    observe(observation, now);
  };
  h.d.setAvailable = async () => {
    if (!replaced && h.d.values.get('measure_power') === 0) {
      replaced = true;
      zeroBeforeReplacement = zero !== null;
      h.deliver(100750, 600);
    }
    return available();
  };
  await h.sample(100500, 0);
  await h.d.adapter.refresh(); await settle();
  assert.equal(replaced, true);
  assert.equal(h.d.adapter.currentPowerObservation(100750).powerW, 600);
  for (const at of [101000, 102000, 103000]) { await h.sample(at, 600); await h.tick(at); }
  assert.equal(h.events.length, 0, 'an asynchronous latest-value reread would lose the applied zero');
  assert.equal(zeroBeforeReplacement, true, 'deliver the concrete observation before SDK completion yields further work');
  assert.equal(Object.isFrozen(zero), true);
  assert.equal(zero.receivedAt, 100500);
  assert.equal(zero.powerW, 0, 'later projection cannot mutate the supplied historical receipt');
  await h.sample(103750, 600); await h.tick(103750);
  assert.equal(h.events.length, 1);
});

test('sustained continuity: ordinary multiple high receipts between ticks complete dwell without starvation', async t => {
  const h = await sustainedContinuityHarness(t);
  for (let at = 100000; at <= 103000; at += 250) {
    await h.sample(at, 600 + (at % 1000));
    if (at % 1000 === 0) await h.tick(at);
    if (at < 103000) assert.equal(h.events.length, 0);
  }
  assert.equal(h.events.length, 1);
  assert.equal(h.d.gridNotificationEventCurrent(h.events[0].state.observation), true);
});

test('sustained continuity: source withdrawal resets fired dwell but preserves cooldown', async t => {
  const h = await sustainedContinuityHarness(t, { cooldown: 10 });
  for (const at of [100000, 101000, 102000, 103000]) { await h.sample(at, 600); await h.tick(at); }
  assert.equal(h.events.length, 1);
  await h.sample(103250, 600, { connectionEpoch: 2 });
  assert.equal(h.d.adapter.currentPowerObservation(103250), null);
  await h.sample(103500, 600, { connectionEpoch: 2 });
  for (let at = 104000; at < 113000; at += 1000) {
    await h.sample(at, 600, { connectionEpoch: 2 }); await h.tick(at);
    assert.equal(h.events.length, 1, 'unknown gap cannot erase the previous delivery cooldown');
  }
  await h.sample(113000, 600, { connectionEpoch: 2 }); await h.tick(113000);
  assert.equal(h.events.length, 2);
});

test('sustained continuity: optional CT2 receipts cannot renew CT1 dwell or expiry', async t => {
  const h = await sustainedContinuityHarness(t);
  await h.sample(100000, 600); await h.tick(100000);
  const expires = h.d.adapter.currentPowerObservation(100000).validUntil;
  for (const at of [101000, 102000, 103000, expires]) {
    h.setNow(at);
    const ct2 = nested(1, Buffer.concat([nested(1, scalar(991, 999999)), int(6, 0), int(8, 254), int(9, 21), int(14, at)]));
    h.d.subscriptions.at(-1)(ct2, `/app/device/property/${sn}`,
      { receivedAt: at, receivedMonoMs: at, retained: false, duplicate: false, connectionEpoch: 1 });
    await settle(); await h.tick(at);
    assert.equal(h.events.length, 0);
  }
  assert.equal(h.d.adapter?.currentPowerObservation(expires) ?? null, null);
});

test('below Flow keeps CT1 and CT2 dwell independent and rejects missing, partial and stale power', async t => {
  let now = 100000; let seq = 0; let connected = true;
  t.mock.method(Date, 'now', () => now);
  const device = new Driver(); enabled(device);
  device.displaySettings.display_ct2 = 'single_phase';
  device.getAvailable = () => device.available;
  const ct2Current = () => require('../.homeybuild/lib/energyFlows').evaluate('meter_ct2_current', {}, device.energyWatch.view(now,false), now);
  const card = new EventEmitter(); const events = [];
  card.getArgumentValues = async () => ['ct1', 'ct2'].map(channel => ({ channel, direction: 'import', watts: 500,
    seconds: 1, hysteresis: 100, cooldown: 0 }));
  card.trigger = async (_device, tokens, state) => events.push({ tokens, state });
  device.homey.flow = { getDeviceTriggerCard: id => id === 'smartmeter_dual_ct_power_below_sustained' ? card : undefined };
  await device.onInit(); await settle();
  t.after(() => device.onUninit());
  async function sample(at, fields, metadata = {}) {
    now = at;
    const bytes = nested(1, Buffer.concat([nested(1, Buffer.concat(fields.map(([field, power]) => scalar(field, power)))),
      int(6, 0), int(8, 254), int(9, 21), int(14, ++seq)]));
    device.subscriptions[0](bytes, `/app/device/property/${sn}`,
      { receivedAt: at, receivedMonoMs: at, retained: false, duplicate: false, connectionEpoch: 1, isCurrent: () => connected, ...metadata });
    await settle();
  }
  const ct1 = [[515, 120], [962, 120], [963, 0], [772, 0]];
  const ct2 = [[998, -100], [991, -100], [992, 0], [993, 0]];
  await sample(100000, ct2); await sample(101000, ct2);
  assert.equal(events.length, 0, 'CT2 is off until its polarity is confirmed');
  assert.equal(ct2Current(), false);
  device.displaySettings.ct2_flow_import_sign = 'negative';
  await sample(102000, ct1);
  await sample(103000, ct2);
  assert.equal(ct2Current(), true);
  await sample(103400, [[991, 0]]);
  assert.equal(ct2Current(), false);
  await sample(104000, ct2);
  assert.equal(events.length, 0, 'partial CT2 must restart dwell, and CT2 must not advance CT1');
  await sample(105000, ct1);
  assert.equal(events[0].state.channel, 'ct1');
  await sample(105100, ct2);
  assert.equal(events.length, 2);
  assert.equal(events[1].state.channel, 'ct2');
  assert.equal(events[1].tokens.power, 100);
  assert.equal(ct2Current(), true);
  assert.equal(device.belowNotificationEventCurrent('ct2', events[1].state.observation), true);
  assert.equal(device.belowNotificationEventCurrent('ct1', events[1].state.observation), false);
  connected = false;
  assert.equal(device.belowNotificationEventCurrent('ct1', events[0].state.observation), false, 'CT1 rejects pending delivery immediately on disconnect');
  assert.equal(ct2Current(), false);
  assert.equal(device.belowNotificationEventCurrent('ct2', events[1].state.observation), false, 'CT2 rejects pending delivery immediately on disconnect');
  connected = true;
  await sample(110100, ct2, { retained: true });
  assert.equal(device.belowNotificationEventCurrent('ct2', events[1].state.observation), false, 'exact expiry despite retained packet');
  now = events[0].state.observation.validUntil;
  assert.equal(device.belowNotificationEventCurrent('ct1', events[0].state.observation), false);
  assert.equal(events.length, 2);
});

test('sustained continuity: failed power SDK settlement cannot advance notification dwell', async t => {
  const h = await sustainedContinuityHarness(t);
  await h.sample(100000, 600); await h.tick(100000);
  const write = h.d.setCapabilityValue.bind(h.d);
  h.d.setCapabilityValue = async (id, value) => {
    if (id === 'measure_power' && value === 700) throw Error('synthetic failed publication');
    return write(id, value);
  };
  await h.sample(103000, 700); await h.tick(103000);
  assert.equal(h.events.length, 0);
  assert.equal(h.d.adapter, null);
});

test('sustained continuity: observer callback failure cannot close accounting or reject core projection', async t => {
  const h = await sustainedContinuityHarness(t);
  h.d.gridNotifications.tick = () => { throw Error('synthetic optional observer failure'); };
  await h.sample(100000, 600);
  assert.equal(h.d.values.get('measure_power'), 600);
  assert.equal(h.d.adapter.diagnostics().active, true);
  assert.equal(h.d.adapter.currentPowerObservation(100000).powerW, 600);
  h.d.gridNotifications.tick = () => {};
});

test('sustained continuity: failed own SDK tile read withdraws qualification without closing accounting', async t => {
  const h = await sustainedContinuityHarness(t);
  await h.sample(100000, 600); await h.tick(100000);
  const read = h.d.getCapabilityValue.bind(h.d); let unavailable = true;
  h.d.getCapabilityValue = id => {
    if (unavailable && id === 'measure_power') throw Error('synthetic unavailable tile metadata');
    return read(id);
  };
  await h.sample(103000, 600);
  assert.equal(h.d.adapter.diagnostics().active, true);
  unavailable = false;
  for (const at of [103250, 104250, 105250]) { await h.sample(at, 600); await h.tick(at); }
  assert.equal(h.events.length, 0, 'unreadable own SDK qualification cannot leave the old dwell armed');
  await h.sample(106250, 600); await h.tick(106250);
  assert.equal(h.events.length, 1);
});

test('existing qualified Energy subscriber recovers a denied topic with fresh CT1 and preserved counter anchors', async t => {
  let now = 100000; let healed = false; let propertyCalls = 0; let client;
  t.mock.method(Date, 'now', () => now);
  const timers = new Set();
  t.mock.method(global, 'setTimeout', (fn, ms) => { const timer = { fn, at: now + ms }; timers.add(timer); return timer; });
  t.mock.method(global, 'clearTimeout', timer => timers.delete(timer));
  class Client extends EventEmitter {
    constructor() { super(); this.connected = false; }
    subscribe(topic, _opts, callback) {
      if (topic === `/app/device/property/${sn}`) propertyCalls++;
      callback(null, [{ topic, qos: topic === `/app/device/property/${sn}` && !healed ? 128 : 0 }]);
    }
    unsubscribe() {}
    end(_force, options, callback) { this.connected = false; (typeof options === 'function' ? options : callback)?.(); }
  }
  const load = Module._load; let Shared;
  try {
    Module._load = function (name, ...args) {
      if (name === 'mqtt') return { connect() {
        client = new Client(); queueMicrotask(() => { client.connected = true; client.emit('connect'); }); return client;
      } };
      return load.call(this, name, ...args);
    };
    Shared = require('../.homeybuild/lib/EcoFlowAppMqtt').EcoFlowAppMqtt;
  } finally { Module._load = load; }
  const mqtt = new Shared({ client: { getSession: async () => account,
    getMqttCredentials: async () => ({ account: 'synthetic', password: 'synthetic', url: 'mqtt-e.ecoflow.com' }) } });
  const d = new Driver(); enabled(d);
  d.values.set('meter_power.imported', 9); d.values.set('meter_power.exported', 8);
  d.store.set(DUAL_CT_ENERGY_CHECKPOINT_KEY, makeDualCtEnergyCheckpoint(binding, contract.timing, 1, 9000, 8000));
  d.homey.app.subscribeAppRealtime = async (serial, handler) => { await mqtt.connect(); mqtt.subscribe(serial, handler); return true; };
  d.homey.app.unsubscribeAppRealtime = (serial, handler) => mqtt.unsubscribe(serial, handler);
  try {
    await d.onInit(); const socket = client;
    for (let second = 1; second <= 60; second++) {
      now = 100000 + second * 1000;
      if (second === 20) healed = true;
      for (const timer of [...timers]) if (timer.at <= now) { timers.delete(timer); timer.fn(); }
      for (const timer of [...d.timers.values()]) if (timer.interval) timer.fn();
      await settle();
    }
    assert.equal(propertyCalls, 4); assert.equal(client, socket);
    assert.equal(mqtt.getDeliveryDiagnostics(sn).activeTopics, 2);
    assert.equal(d.available, false, 'accepted SUBACK is not a fresh reading');
    assert.equal(d.values.get('meter_power.imported'), 9);
    client.emit('message', `/app/device/property/${sn}`, payload(3600), { retain: false, dup: false }); await settle();
    assert.equal(d.available, true); assert.equal(d.values.get('measure_power'), 3600);
    assert.equal(d.values.get('meter_power.imported'), 9, 'first recovery anchors without backfill');
    now += 1000;
    client.emit('message', `/app/device/property/${sn}`, payload(3600), { retain: false, dup: false }); await settle();
    assert.equal(d.values.get('meter_power.imported'), 9.001);
    assert.equal(d.values.get('meter_power.exported'), 8);
  } finally { await d.onUninit(); await mqtt.end(); }
  assert.equal(timers.size, 0);
});
test('qualified CT1 condition preserves strict sign/equality and rejects stale, mismatching, withdrawn or optional CT2 inputs', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d);
  const dependencies = d.energyDependencies();
  const fastContract = { ...contract, freshnessMs: 5000 };
  d.energyDependencies = () => ({ ...dependencies, resolve: () => fastContract });
  d.store.set('dualCtEnergySourceBinding', dualCtGridBinding({
    account: dualCtAccountBinding(account), device: sn, grid: 'homey_property_grid', session: 'one',
  }, fastContract));
  await d.onInit();
  t.after(() => d.onUninit());
  assert.throws(() => d.gridPowerAbove('import', 0));
  const handler = d.subscriptions[0];
  handler(payload(100), `/app/device/property/${sn}`); await settle();
  assert.equal(d.gridPowerAbove('import', 99), true); assert.equal(d.gridPowerAbove('import', 100), false);
  assert.equal(d.gridPowerAbove('export', 0), false);
  for (const [direction, watts] of [['sideways', 0], ['import', NaN], ['import', -1], ['import', '0']]) assert.throws(() => d.gridPowerAbove(direction, watts));
  d.values.set('measure_power', 99); assert.throws(() => d.gridPowerAbove('import', 0)); d.values.set('measure_power', 100);
  now += 1; handler(payload(-100), `/app/device/property/${sn}`); await settle();
  assert.equal(d.gridPowerAbove('export', 99), true); assert.equal(d.gridPowerAbove('export', 100), false);
  now += 1; handler(payload(0), `/app/device/property/${sn}`); await settle();
  assert.equal(d.gridPowerAbove('import', 0), false); assert.equal(d.gridPowerAbove('export', 0), false);
  now += 4999; assert.equal(d.gridPowerAbove('export', 0), false);
  now += 1; assert.throws(() => d.gridPowerAbove('export', 0));
  const detailsOnly = nested(1, Buffer.concat([nested(1, scalar(991, 999999)), int(6, 0), int(8, 254), int(9, 21)]));
  handler(detailsOnly, `/app/device/property/${sn}`); await settle();
  assert.throws(() => d.gridPowerAbove('import', 0), 'CT2 must not renew CT1');
  now += 1; handler(payload(100), `/app/device/property/${sn}`); await settle();
  assert.throws(() => d.gridPowerAbove('import', 0), 'the first post-gap frame resets the existing accounting anchor');
  now += 1; handler(payload(100), `/app/device/property/${sn}`); await settle();
  assert.equal(d.gridPowerAbove('import', 0), true);
  d.store.set('dualCtEnergyConsent', 0); assert.throws(() => d.gridPowerAbove('import', 0));
  await d.onUninit(); assert.throws(() => d.gridPowerAbove('import', 0));
});
test('unadopted Energy driver stays unavailable without auth, subscriptions, timers, store writes or resets', async () => {
  const d = new Driver(); d.store.delete('dualCtEnergyConsent'); d.values.set('meter_power.imported', 9); d.values.set('meter_power.exported', 8); await d.onInit();
  assert.equal(d.available, false); assert.equal(d.values.get('measure_power'), null);
  assert.equal(d.values.get('meter_power.imported'), 9); assert.equal(d.values.get('meter_power.exported'), 8);
  assert.equal(d.subscriptions.length, 0); assert.equal(d.timers.size, 0);
  assert.equal(d.writes.some(row => row[0] === 'store' || row[0] === 'energy'), false);
  await d.onUninit(); assert.equal(d.homey.settings.listenerCount('set'), 0);
});
test('real driver/session persists CT1-only totals, handles expiry, account changes and late callbacks', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d); await d.onInit();
  assert.equal(d.subscriptions.length, 1); const handler = d.subscriptions[0];
  handler(payload(3600), `/app/device/property/${sn}`); await settle();
  now = 2000; handler(payload(3600), `/app/device/property/${sn}`); await settle();
  assert.equal(d.available, true); assert.equal(d.values.get('measure_power'), 3600);
  assert.ok(Math.abs(d.values.get('meter_power.imported') - 0.001) < 1e-9);
  assert.equal(d.values.get('meter_power.exported'), 0);
  const persist = d.writes.findIndex(row => row[0] === 'store');
  const projection = d.writes.findIndex(row => row[0] === 'cap' && row[1] === 'meter_power.imported');
  assert.ok(persist < projection, 'persist before Homey projection');
  const total = d.values.get('meter_power.imported');
  now = 92000; d.timers.values().next().value.fn(); await settle();
  assert.equal(d.available, false); assert.equal(d.values.get('measure_power'), null);
  assert.equal(d.values.get('meter_power.imported'), total); assert.equal(d.detached.includes(handler), true);
  handler(payload(900000), `/app/device/property/${sn}`); await settle(); assert.equal(d.values.get('meter_power.imported'), total);
  await d.onUninit(); assert.equal(d.timers.size, 0);
});
test('one process authority blocks a second device and credential edits synchronously detach the first', async t => {
  t.mock.method(Date, 'now', () => 1000);
  const first = new Driver(); enabled(first); const second = new Driver(); enabled(second);
  try {
    await first.onInit(); await second.onInit();
    assert.equal(first.subscriptions.length, 1); assert.equal(second.subscriptions.length, 0);
    assert.equal(second.writes.some(row => row[0] === 'store'), false);
    first.homey.settings.emit('set', 'appAuthPassword');
    assert.equal(first.detached.length, 1); await settle(); assert.equal(first.available, false);
  } finally { await first.onUninit(); await second.onUninit(); }
});

test('missing or older native checkpoint cannot overwrite already projected cumulative energy', async t => {
  t.mock.method(Date, 'now', () => 1000);
  for (const existing of [false, true]) {
    const d = new Driver(); enabled(d); d.values.set('meter_power.imported', 9);
    if (existing) d.store.set(DUAL_CT_ENERGY_CHECKPOINT_KEY, makeDualCtEnergyCheckpoint(binding, contract.timing, 1, 8000, 0));
    await d.onInit();
    assert.equal(d.subscriptions.length, 0); assert.equal(d.values.get('meter_power.imported'), 9);
    assert.equal(d.writes.some(row => row[0] === 'store'), false);
    await d.onUninit();
  }
});
test('new runtime instance restores committed totals and establishes a new anchor without downtime backfill', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const first = new Driver(); enabled(first); await first.onInit();
  first.subscriptions[0](payload(3600), `/app/device/property/${sn}`); await settle();
  now = 2000; first.subscriptions[0](payload(3600), `/app/device/property/${sn}`); await settle();
  await first.onUninit();
  const second = new Driver(); enabled(second); second.store = new Map(first.store); second.values = new Map(first.values);
  now = 102000; await second.onInit(); assert.equal(second.subscriptions.length, 1);
  assert.equal(second.values.get('meter_power.imported'), first.values.get('meter_power.imported'));
  second.subscriptions[0](payload(3600), `/app/device/property/${sn}`); await settle();
  assert.ok(Math.abs(second.values.get('meter_power.imported') - 0.001) < 1e-9);
  now += 1000; second.subscriptions[0](payload(3600), `/app/device/property/${sn}`); await settle();
  assert.ok(Math.abs(second.values.get('meter_power.imported') - 0.002) < 1e-9);
  await second.onUninit();
});

test('a queued old expiry tick cannot call an adapter or reader after teardown', async t => {
  t.mock.method(Date, 'now', () => 1000);
  const d = new Driver(); enabled(d); await d.onInit();
  const tick = [...d.timers.values()].find(timer => timer.interval).fn;
  const adapter = d.adapter; await d.onUninit();
  let calls = 0; adapter.refresh = async () => { calls++; };
  tick(); await settle(); assert.equal(calls, 0); assert.equal(d.timers.size, 0);
});


test('registered driver cannot project retained, duplicate or unknown-delivery power into the Energy session', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d); await d.onInit();
  const handler = d.subscriptions[0]; const topic = `/app/device/property/${sn}`;
  handler(payload(3600), topic); await settle();
  now = 2000; handler(payload(3600), topic); await settle();
  const total = d.values.get('meter_power.imported'); const saved = d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);
  for (const flags of [null, { retained: true, duplicate: false }, { retained: false, duplicate: true }]) {
    now += 100; handler(payload(99000), topic, flags && { receivedAt: now, receivedMonoMs: now, ...flags }); await settle();
    assert.equal(d.values.get('measure_power'), 3600);
    assert.equal(d.values.get('meter_power.imported'), total); assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved);
  }
  await d.onUninit();
});

test('receipt gaps re-anchor a new session without filling missing time or resetting committed energy', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d); await d.onInit(); const topic = `/app/device/property/${sn}`;
  d.subscriptions[0](payload(3600), topic); await settle();
  now = 2000; d.subscriptions[0](payload(3600), topic); await settle();
  const total = d.values.get('meter_power.imported');
  now = 8000; d.subscriptions[0](payload(99000), topic); await settle();
  assert.equal(d.values.get('meter_power.imported'), total); assert.equal(d.values.get('measure_power'), null);
  assert.equal([...d.timers.values()].filter(timer => !timer.interval).length, 0, 'delivery gap must not tear down the subscription');
  now = 9000; d.subscriptions.at(-1)(payload(3600), topic); await settle();
  assert.equal(d.values.get('meter_power.imported'), total, 'first fresh delivery is an anchor only');
  now = 10000; d.subscriptions.at(-1)(payload(3600), topic); await settle();
  assert.ok(Math.abs(d.values.get('meter_power.imported') - total - 0.001) < 1e-9);
  await d.onUninit();
});

test('native rounded import and export counters survive a reporting gap and runtime restart', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  for (const watts of [5760, -5760]) {
    now = 1000;
    const first = new Driver(); enabled(first);
    const set = first.setCapabilityValue.bind(first);
    first.setCapabilityValue = (id, value) => set(id, typeof value === 'number' && id.startsWith('meter_power.') ? Math.round(value * 1000) / 1000 : value);
    const cap = watts > 0 ? 'meter_power.imported' : 'meter_power.exported';
    try {
      await first.onInit();
      first.subscriptions[0](payload(watts), `/app/device/property/${sn}`); await settle();
      now = 2000; first.subscriptions[0](payload(watts), `/app/device/property/${sn}`); await settle();
      assert.equal(first.values.get(cap), 0.002, 'Homey projects 1.6 Wh to 0.002 kWh');
      const checkpoint = first.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);
      assert.ok(Math.abs((watts > 0 ? checkpoint.importedWh : checkpoint.exportedWh) - 1.6) < 1e-9);
      now = 8000; first.subscriptions[0](payload(watts), `/app/device/property/${sn}`); await settle();
      assert.equal([...first.timers.values()].filter(timer => !timer.interval).length, 0);
      await settle();
      assert.equal(first.subscriptions.length, 1, 'gap recovery retains the subscription and precise checkpoint');
      assert.equal(first.values.get(cap), 0.002, 'recovery never lowers the native counter');
      first.subscriptions.at(-1)(payload(watts), `/app/device/property/${sn}`); await settle();
      assert.equal(first.values.get(cap), 0.002, 'new epoch does not backfill the gap');
      await first.onUninit();
      const second = new Driver(); enabled(second); second.store = new Map(first.store); second.values = new Map(first.values);
      try {
        now = 108000; await second.onInit();
        assert.equal(second.subscriptions.length, 1, 'native precision also survives a process restart');
        assert.equal(second.values.get(cap), 0.002);
      } finally { await second.onUninit(); }
    } finally { await first.onUninit(); }
  }
});

test('native precision still rejects a genuinely older checkpoint in either counter', async t => {
  t.mock.method(Date, 'now', () => 1000);
  for (const cap of ['meter_power.imported', 'meter_power.exported']) {
    for (const [wh, previous, admitted] of [[1.4, 0.001, true], [1.4, 0.002, false], [1.6, 0.003, false]]) {
      const d = new Driver(); enabled(d); d.values.set(cap, previous);
      const imported = cap === 'meter_power.imported' ? wh : 0;
      const exported = cap === 'meter_power.exported' ? wh : 0;
      const saved = makeDualCtEnergyCheckpoint(binding, contract.timing, 1, imported, exported);
      d.store.set(DUAL_CT_ENERGY_CHECKPOINT_KEY, saved);
      try {
        await d.onInit();
        assert.equal(d.subscriptions.length, admitted ? 1 : 0);
        assert.equal(d.values.get(cap), previous, 'no native counter rollback');
        assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved, 'restore never rewrites precision or resets totals');
      } finally { await d.onUninit(); }
    }
  }
});

test('real community driver restores its separate binding, nets three phases and retains local feedback without affecting legacy admission',async t=>{
  let now=1000;t.mock.method(Date,'now',()=>now);
  const {DualCtCommunityTrial}=require('../.homeybuild/lib/dualCtCommunityTrial');
  const prod={productType:421,firmware:'1.0.0.41'};const trial=new DualCtCommunityTrial(()=>now);
  trial.refresh({account:dualCtAccountBinding(account),device:sn,grid:'homey_property_grid',identity:prod,identityObservedAt:now,owned:true});
  const key=dualCtGridBinding({account:dualCtAccountBinding(account),device:sn,grid:'homey_property_grid',session:'one'},trial.resolve(prod));
  const d=new Driver();d.store.set('dualCtEnergyMode','three_phase_community');d.store.set('dualCtEnergySourceBinding',key);
  d.energyDependencies=()=>({enabled:()=>true,resolve:()=>{throw Error('legacy resolver must not admit trial');},
    context:()=>new DualCtHomeyEnergyContext({homey:d.homey,sn,communityThreePhase:true,now:Date.now,
      client:()=>({getSession:async()=>account,getDeviceList:async()=>[{sn,shared:false,modelCodes:[{field:'productType',code:421}]}]}),
      readFirmware:async()=>prod.firmware,reader:async()=>({list:async()=>({}),close(){}})})});
  await d.onInit();const emit=()=>d.subscriptions.at(-1)(nested(1,Buffer.concat([nested(1,Buffer.concat([[962,2000],[963,-1500],
    [772,-1000],[515,-500],[991,50000],[992,50000],[993,50000],[998,150000]].map(([f,v])=>scalar(f,v)))),int(8,254),int(9,21),int(14,++sequence)])),`/app/device/property/${sn}`);
  emit();await settle();now+=1000;emit();await settle();
  assert.equal(d.values.get('measure_power'),-500);assert.equal(d.values.get('meter_power.exported'),0,'native projection rounds sub-Wh; exact storage retains it');
  assert.ok(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY).exportedWh>0);
  const report=d.getDualCtCommunityFeedback();assert.equal(report.eligibleIntervalMs,1000);assert.equal(report.hardwareValidated,false);
  assert.equal(report.counts.eligible_interval,1);assert.equal(report.uploadedAutomatically,false);
  const beforeGap=structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  now+=6000;emit();await settle();
  assert.equal(d.subscriptions.length,1,'three-phase gap must not enter a blind reconnect window');
  assert.equal(d.values.get('measure_power'),null);
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY),beforeGap);
  now+=1000;emit();await settle();
  assert.equal(d.values.get('measure_power'),-500);
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY),beforeGap,'first resumed frame anchors without filling the gap');
  now+=1000;emit();await settle();
  assert.ok(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY).exportedWh>beforeGap.exportedWh);
  const saved=structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));await d.onUninit();
  now+=100000;await d.onInit();assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY),saved);
  emit();await settle();assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY),saved);await d.onUninit();
});

test('real Energy display settings never change the active subscription, core counter checkpoint or accounting mode',async t=>{
  let now=1000;t.mock.method(Date,'now',()=>now);const d=new Driver();enabled(d);await d.onInit();
  d.subscriptions[0](payload(600),`/app/device/property/${sn}`);await settle();now+=1000;
  d.subscriptions[0](payload(600),`/app/device/property/${sn}`);await settle();
  const before={store:structuredClone([...d.store]),core:['measure_power','meter_power.imported','meter_power.exported'].map(k=>d.values.get(k)),ids:[...d.values.keys()]};
  d.writes.length=0;
  await d.onSettings({newSettings:{display_ct1:'three_phase',display_ct2:'three_phase'},changedKeys:['display_ct1','display_ct2']});
  assert.equal(d.capOptions.get('dual_ct_preview_voltage.a_p3').uiComponent,'sensor');
  assert.equal(d.capOptions.get('dual_ct_preview_net.b').uiComponent,'sensor');
  await d.onSettings({newSettings:{display_ct1:'single_phase',display_ct2:'off'},changedKeys:['display_ct1','display_ct2']});
  assert.equal(d.capOptions.get('dual_ct_preview_voltage.a_p3').uiComponent,null);
  assert.equal(d.capOptions.get('dual_ct_preview_net.b').uiComponent,null);
  assert.deepEqual([...d.store],before.store);assert.deepEqual([...d.values.keys()],before.ids);
  assert.deepEqual(['measure_power','meter_power.imported','meter_power.exported'].map(k=>d.values.get(k)),before.core);
  assert.equal(d.writes.some(w=>w[0]==='store'||w[0]==='energy'),false);
  assert.equal(d.subscriptions.length,1);assert.equal(d.detached.length,0);assert.equal(d.available,true);
  await d.onUninit();
});

test('optional detail capability failure cannot block the existing Energy subscription or counter updates',async t=>{
  let now=1000;t.mock.method(Date,'now',()=>now);const d=new Driver();enabled(d);
  d.addCapability=async()=>{throw Error('synthetic UI capability failure');};
  await d.onInit();assert.equal(d.subscriptions.length,1);
  d.subscriptions[0](payload(600),`/app/device/property/${sn}`);await settle();now+=1000;
  d.subscriptions[0](payload(600),`/app/device/property/${sn}`);await settle();
  assert.equal(d.values.get('measure_power'),600);assert.equal(d.available,true);
  assert.ok(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY).importedWh>0);await d.onUninit();
});

test('synthetic sparse three-frame feed reproduces accepted packets, gap, unrelated message and honest stale Energy', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabledCommunity(d);
  const monitor = new DualCtMonitor({ account: 'synthetic', device: sn, session: 'sparse' });
  let accepted = 0;
  try {
    await d.onInit(); const handler = d.subscriptions[0]; const topic = `/app/device/property/${sn}`;
    const emit = bytes => {
      if (monitor.observe(bytes, topic, now, now)) accepted++;
      handler(bytes, topic);
    };
    const saved = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
    emit(payload(3600, false)); await settle();
    now = 7000; emit(payload(3600, false)); await settle();
    now = 8000; emit(nested(1, Buffer.concat([nested(1, scalar(962, 900000)), int(8, 254), int(9, 22), int(14, ++sequence)]))); await settle();
    now = 258600; await d.context.refresh(); await d.adapter.refresh();
    assert.equal(accepted, 2);
    assert.equal(Object.hasOwn(d.getDualCtEnergyDiagnostics(), 'feed'), false, 'single-phase feed is omitted in three-phase mode');
    assert.deepEqual(monitor.getRejectionCounts(), { unrelated_message: 1 });
    assert.equal(monitor.snapshot(now, key => key).values.dual_ct_preview_status, 'stale');
    const feedback = d.getDualCtCommunityFeedback();
    assert.deepEqual(feedback.counts, { anchor: 1, delivery_rejected: 2, delivery_gap: 1, not_ct1_property_upload: 1 });
    assert.equal(feedback.eligibleIntervalMs, 0); assert.equal(feedback.rejectedGapMs, 0);
    assert.equal(d.available, false); assert.equal(d.values.get('measure_power'), null);
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved);
    assert.equal(d.subscriptions.length, 1); assert.equal(d.detached.length, 0);
    now += 1000; emit(payload(3600, false)); await settle();
    assert.equal(d.available, true); assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved, 'resume anchors without filling missing time');
    now += 1000; emit(payload(3600, false)); await settle();
    assert.ok(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY).importedWh > saved.importedWh);
  } finally { await d.onUninit(); }
});

test('a fast transport reconnection cannot integrate across socket epochs even with increasing sequences', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  for (const [setup, watts] of [[enabled, 3600], [enabled, -3600], [enabledCommunity, 3600], [enabledCommunity, -3600]]) {
    now = 1000; const d = new Driver(); setup(d);
    try {
      await d.onInit(); const handler = d.subscriptions[0]; const topic = `/app/device/property/${sn}`;
      const emit = epoch => handler(payload(watts, setup === enabled), topic, { receivedAt: now, receivedMonoMs: now, retained: false, duplicate: false, connectionEpoch: epoch });
      emit(1); await settle(); now += 1000; emit(1); await settle();
      const saved = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
      now += 1000; emit(2); await settle();
      assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved, 'socket gap is unknown even below five seconds');
      assert.equal(d.available, false); assert.equal(d.values.get('measure_power'), null);
      now += 1000; emit(2); await settle();
      assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved, 'first resumed sample anchors only');
      now += 1000; emit(2); await settle();
      const counter = watts > 0 ? 'importedWh' : 'exportedWh';
      assert.ok(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY)[counter] > saved[counter]);
      assert.equal(d.subscriptions.length, 1); assert.equal(d.detached.length, 0);
    } finally { await d.onUninit(); }
  }
});


test('paired mode summary follows stored consent, never display settings; summary failure preserves details', async () => {
  for (const mode of [undefined, 'three_phase_community']) {
    const d = new Driver(); d.homey.__ = key => key;
    if (mode) d.store.set('dualCtEnergyMode', mode);
    const before = structuredClone([...d.store]);
    const expected = mode ? 'pairedThreePhase' : 'pairedSinglePhase';
    await d.configureDetails();
    assert.equal(d.displaySettings.paired_mode_summary, `dual_ct_energy.${expected}`);
    await d.onSettings({newSettings:{display_ct1:mode ? 'single_phase' : 'three_phase',paired_mode_summary:'forged'},changedKeys:['display_ct1']});
    assert.equal(d.displaySettings.paired_mode_summary, `dual_ct_energy.${expected}`);
    assert.deepEqual([...d.store], before);
    d.setSettings = async () => { throw Error('synthetic label failure'); };
    await assert.doesNotReject(d.configureDetails({display_ct2:'three_phase'}));
    assert.equal(d.capOptions.get('dual_ct_preview_voltage.b_p3').uiComponent, 'sensor');
  }
});

test('startup diagnostics distinguish source, contract, binding and subscription failures without resetting counters', async t => {
 t.mock.method(Date,'now',()=>1000);
 for(const stage of ['source','contract','binding','subscription']) {
  const d = new Driver(); enabledCommunity(d);
  const deps = d.energyDependencies(), context = deps.context();
  deps.context = () => context;
  const trialBinding = d.getStoreValue('dualCtEnergySourceBinding');
  if (stage === 'source') context.refresh = async () => { throw Error('PRIVATE account'); };
  if (stage === 'contract') context.resolveContract = () => null;
  if(stage==='binding') d.store.set('dualCtEnergySourceBinding','synthetic-other');
  if(stage==='subscription') d.homey.app.subscribeAppRealtime=async()=>{throw Error('PRIVATE broker');};
  d.energyDependencies=()=>deps;
  d.values.set('meter_power.imported',2);d.values.set('meter_power.exported',1);
  d.store.set(DUAL_CT_ENERGY_CHECKPOINT_KEY,makeDualCtEnergyCheckpoint(trialBinding,contract.timing,1,2000,1000));
  const before=structuredClone([...d.store]);
  try {await d.onInit();const evidence=d.getDualCtCommunityFeedback();
   assert.equal(evidence.counts[`startup_${stage}_failed`],1);
   assert.doesNotMatch(JSON.stringify(evidence),/PRIVATE|synthetic-other/);
   assert.equal(d.values.get('meter_power.imported'),2);assert.equal(d.values.get('meter_power.exported'),1);
   assert.deepEqual([...d.store],before);
   assert.equal([...d.timers.values()].filter(x=>!x.interval).length,1);
  }finally{await d.onUninit();assert.equal(d.timers.size,0);}
 }
});

test('busy transport with one sparse CT1 anchor can show recent detail while Energy expires, then recover without backfill', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabledCommunity(d);
  const monitor = new DualCtMonitor({ account: 'synthetic', device: sn, session: 'sparse_latest' });
  try {
    await d.onInit(); const handler = d.subscriptions[0]; const topic = `/app/device/property/${sn}`;
    const emit = bytes => { const accepted = monitor.observe(bytes, topic, now, now); handler(bytes, topic); return accepted; };
    const unrelated = nested(1, Buffer.concat([nested(1, scalar(962, 900000)), int(8, 254), int(9, 22), int(14, ++sequence)]));
    assert.equal(emit(unrelated), false); await settle();
    now = 17000; assert.equal(emit(payload(3600, false)), true); await settle();
    const saved = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
    const feedback = d.getDualCtCommunityFeedback();
    assert.deepEqual(feedback.counts, { delivery_rejected: 1, not_ct1_property_upload: 1, anchor: 1 });
    assert.equal(feedback.eligibleIntervalMs, 0);
    assert.deepEqual(feedback.messageEvidence.groups.map(row => row.outcome), ['not_ct1_property_upload', 'delivery_eligible']);
    assert.deepEqual(feedback.messageEvidence.groups.map(row => row.cmdId), [22, 21]);
    now += 59600; await d.adapter.refresh();
    assert.equal(monitor.snapshot(now, key => key).recent, true, 'detail age remains within 90 seconds');
    assert.equal(d.available, false, 'one old sample cannot represent live grid power');
    assert.equal(d.values.get('measure_power'), null);
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved);
    // Renew identity only, as the normal runtime does. Identity is not measurement freshness.
    now = 110000; await d.context.refresh(); await d.adapter.refresh();
    assert.equal(monitor.snapshot(now, key => key).recent, false);
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved);
    assert.equal(d.subscriptions.length, 1); assert.equal(d.detached.length, 0);
    now += 1000; emit(payload(3600, false)); await settle();
    assert.equal(d.values.get('measure_power'), null, 'cross-gap packet resets the accounting anchor');
    now += 1000; emit(payload(3600, false)); await settle();
    assert.equal(d.available, true); assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved);
    now += 1000; emit(payload(3600, false)); await settle();
    assert.equal(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY).importedWh, saved.importedWh + 1);
    assert.equal(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY).exportedWh, saved.exportedWh);
    assert.equal(d.getDualCtCommunityFeedback().eligibleIntervalMs, 1000);
    assert.equal(d.subscriptions.length, 1); assert.equal(d.detached.length, 0);
  } finally { await d.onUninit(); }
});


test('single-phase startup diagnostics survive recovery without exposing community trial claims or clearing counters', async () => {
  const d = new Driver(); enabled(d);
  d.values.set('meter_power.imported', 9); d.values.set('meter_power.exported', 8);
  d.energyDependencies = () => ({ enabled: () => true, resolve: () => contract,
    context: () => new DualCtHomeyEnergyContext({ homey: {}, sn, client: () => null }) });
  await d.onInit();
  const diag = d.getDualCtEnergyDiagnostics();
  assert.equal(diag.mode, 'single_phase'); assert.equal(diag.startupStage, 'source');
  assert.equal(diag.context.stage, 'selection'); assert.equal(diag.context.reason, 'account_required');
  assert.equal(diag.retryScheduled, true); assert.equal(diag.active, false);
  assert.equal(d.getDualCtCommunityFeedback(), null);
  assert.equal(d.values.get('meter_power.imported'), 9); assert.equal(d.values.get('meter_power.exported'), 8);
  assert.equal(d.subscriptions.length, 0); assert.doesNotMatch(JSON.stringify(diag), /DUALCTSYNTHETIC01|synthetic_contract/);
  await d.onUninit();
});

test('real SDK-only startup respects an explicitly reviewed excluded Office meter and preserves existing counter checkpoints', async t => {
  t.mock.method(Date, 'now', () => 100000);
  const d = new Driver(); enabled(d);
  const saved = makeDualCtEnergyCheckpoint(binding, contract.timing, 1, 25000, 1000);
  d.store.set(DUAL_CT_ENERGY_CHECKPOINT_KEY, saved); d.values.set('meter_power.imported', 25); d.values.set('meter_power.exported', 1);
  const settings = { property_meter_role: 'not_included' };
  const port = (s, opts) => ({ getData: () => ({ sn: s }), getCapabilities: () => ['measure_power','meter_power.imported'],
    getEnergy: () => null, getSettings: () => opts, getName: () => 'Synthetic meter' });
  d.homey.manifest = { id: 'uk.co.zarb.ecoflow', drivers: [{ id: 'smartmeter', energy: { cumulative: true } },
    { id: 'smartmeter_dual_ct_energy', energy: { cumulative: true } }] };
  d.homey.drivers = { getDriver: id => ({ getDevices: () => id === 'smartmeter' ? [port('OFFICESYNTHETIC', settings)] : [port(sn, {})] }) };
  d.homey.api = { getOwnerApiToken() { assert.fail('broad API'); } };
  const deps = d.energyDependencies();
  d.energyDependencies = () => ({ ...deps, context: () => new DualCtHomeyEnergyContext({ homey: d.homey, sn,
    ownDevice: { sn, driverId: 'homey:app:uk.co.zarb.ecoflow:smartmeter_dual_ct_energy' },
    client: () => ({ getSession: async () => account, getDeviceList: async () => [{ sn, shared: false, modelCodes: [{ field: 'productType', code:421 }] }] }),
    readFirmware: async () => identity.firmware }) });
  await d.onInit();
  assert.equal(d.subscriptions.length, 1); assert.equal(d.getDualCtEnergyDiagnostics().active, true);
  assert.equal(d.values.get('meter_power.imported'), 25); assert.equal(d.values.get('meter_power.exported'), 1);
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved);
  settings.property_meter_role = 'unreviewed';
  await d.onUninit(); await d.onInit();
  assert.equal(d.getDualCtEnergyDiagnostics().context.reason, 'energy_role_review_required');
  assert.equal(d.getDualCtEnergyDiagnostics().active, false);
  assert.equal(d.values.get('meter_power.imported'), 25); assert.equal(d.values.get('meter_power.exported'), 1);
  await d.onUninit();
});

test('single-phase support distinguishes traffic, qualified zero power and stale CT1 without bridging gaps', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d);
  const topic = `/app/device/property/${sn}`;
  const feed = () => d.getDualCtEnergyDiagnostics().feed;
  const unseen = { lastPacketAgeSec: null, lastAcceptedCt1AgeSec: null, lastRejectionAgeSec: null, lastRejectionReason: null };
  await d.onInit();
  try {
    const deliver = d.subscriptions[0];
    assert.deepEqual(feed(), unseen);
    deliver(payload(0), topic, { receivedAt: 950, receivedMonoMs: 950, retained: false, duplicate: false });
    await settle();
    assert.deepEqual(feed(), { ...unseen, lastPacketAgeSec: 0, lastAcceptedCt1AgeSec: 0.05 });
    const checkpoint = d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);

    now = 2000;
    deliver(payload(300), topic, { receivedAt: now, receivedMonoMs: now, retained: true, duplicate: false });
    await settle();
    assert.deepEqual(feed(), { lastPacketAgeSec: 0, lastAcceptedCt1AgeSec: 1.05,
      lastRejectionAgeSec: 0, lastRejectionReason: 'delivery_not_live' });

    now = 3000;
    deliver(payload(500, false), topic);
    await settle();
    assert.ok(d.getDualCtEnergyDiagnostics().messageEvidence.groups.some(row => row.cmdId === 21 && row.outcome === 'delivery_eligible'),
      'a packet can pass the transport guard and still fail semantic qualification');
    assert.equal(feed().lastRejectionReason, 'encoding_contract_conflict');
    assert.equal(feed().lastAcceptedCt1AgeSec, 2.05);

    now = 61000;
    for (const timer of d.timers.values()) if (timer.interval) timer.fn();
    await settle();
    now = 100000;
    await d.adapter.refresh();
    assert.deepEqual(feed(), { lastPacketAgeSec: 97, lastAcceptedCt1AgeSec: 99.05,
      lastRejectionAgeSec: 97, lastRejectionReason: 'encoding_contract_conflict' });
    assert.equal(d.values.get('measure_power'), null);
    deliver(payload(0), topic); await settle();
    assert.equal(feed().lastRejectionReason, 'delivery_gap');
    now += 1000;
    deliver(payload(0), topic); await settle();
    assert.deepEqual(feed(), { lastPacketAgeSec: 0, lastAcceptedCt1AgeSec: 0,
      lastRejectionAgeSec: 1, lastRejectionReason: 'delivery_gap' });
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), checkpoint);
    d.homey.settings.emit('set', 'appAuthEmail');
    await settle();
    deliver(payload(1000), topic);
    assert.deepEqual(feed(), unseen, 'old account handlers cannot repopulate the new report');
    assert.deepEqual(d.getDualCtEnergyDiagnostics().messageEvidence.groups, []);
  } finally { await d.onUninit(); }
});

test('failed single-phase checkpoint does not advance the last accepted CT1 receipt', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d);
  await d.onInit();
  try {
    const topic = `/app/device/property/${sn}`;
    d.subscriptions[0](payload(3600), topic); await settle();
    const checkpoint = d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);
    const pending = deferredSdk();
    d.setStoreValue = async () => { await pending.promise; throw Error('synthetic write failure'); };
    now = 2000;
    d.subscriptions[0](payload(3600), topic); await settle();
    const feed = () => d.getDualCtEnergyDiagnostics().feed;
    assert.equal(feed().lastAcceptedCt1AgeSec, 1);
    now = 3000;
    pending.resolve(); await settle();
    assert.deepEqual(feed(), { lastPacketAgeSec: 1, lastAcceptedCt1AgeSec: 2,
      lastRejectionAgeSec: 0, lastRejectionReason: 'storage_failed' });
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), checkpoint);
  } finally { await d.onUninit(); }
});

test('paired single-phase driver selects only the verified ES21, forgets it on account edit, and starts the new link with an empty reading', async t => {
  const cap = 'dual_ct_linked_grid_power'; const house = 'ES21HOUSE0001'; const office = 'ES21OFFICE001';
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d);
  let host = house;
  const units = [house, office].map((sn, i) => ({ getData: () => ({ sn }), receipt: 0,
    getLinkedGridObservation() { return { watts: i ? -347 : 850, receivedAt: this.receipt, until: this.receipt + 5000, host: sn }; } }));
  d.resolveLinkedHost = async () => host;
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  d.homey.drivers = { getDriver: id => { assert.equal(id, 'stream_5000_unit'); return { getDevices: () => units }; } };
  const tick = async () => { [...d.timers.values()].find(x => x.interval).fn(); await settle(); };
  assert.equal(d.getCapabilityOptions(cap).preventTag, true);
  now++; units[1].receipt = now; await tick(); assert.equal(d.getCapabilityValue(cap), null);
  now++; units[0].receipt = now; await tick(); assert.equal(d.getCapabilityValue(cap), 850);
  assert.equal(d.available, true); assert.equal(d.getCapabilityValue('measure_power'), null);
  assert.throws(() => d.gridPowerAbove('import', 100));
  d.homey.settings.emit('set', 'accessKey'); await tick(); assert.equal(d.getCapabilityValue(cap), null);
  host = office; now = 61000; units[1].receipt = now;
  await tick(); now++; await tick(); assert.equal(d.getCapabilityValue(cap), null);
  units[1].receipt = now; await tick(); assert.equal(d.getCapabilityValue(cap), -347);
  units.push(units[1]); await tick(); assert.equal(d.getCapabilityValue(cap), null);
});
test('community three-phase driver never resolves or exposes the single-phase fallback', async t => {
  const d = new Driver(); enabledCommunity(d); let calls = 0;
  d.resolveLinkedHost = async () => { calls++; return 'ES21HOUSE0001'; };
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  assert.equal(calls, 0); assert.equal(d.hasCapability('dual_ct_linked_grid_power'), false);
  assert.equal(d.getDualCtEnergyDiagnostics().linkedPowerStatus, undefined);
});

test('upgrade re-applies declared protection in place to an already-paired linked tile before exposing watts', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const cap = 'dual_ct_linked_grid_power'; const house = 'ES21HOUSE0001';
  const composed = require('../drivers/smartmeter_dual_ct_energy/driver.compose.json');
  const packaged = require('../app.json').drivers.find(driver => driver.id === 'smartmeter_dual_ct_energy');
  const required = { preventTag: true, preventInsights: true };
  for (const manifest of [composed, packaged]) {
    assert.deepEqual(manifest.capabilitiesOptions[cap], required);
    assert.equal(manifest.capabilities.includes(cap), false, 'remains optional for other installations');
  }
  const d = new Driver(); enabled(d);
  d.values.set(cap, 90);
  const title = { en: 'House reading' }; d.capOptions.set(cap, { title });
  d.resolveLinkedHost = async () => house;
  const added = d.addCapability.bind(d); d.addCapability = id => { assert.notEqual(id, cap); return added(id); };
  let generatedTag = true; let writes = 0; let reads = 0; let acceptOptions = false;
  const inherited = d.setCapabilityOptions.bind(d);
  d.setCapabilityOptions = async (id, options) => {
    if (id === cap) {
      writes++;
      assert.deepEqual(options, { title, ...required });
      if (!acceptOptions) return; // SDK accepted the call but did not retain the options.
      generatedTag = false;
    }
    return inherited(id, options);
  };
  let receipt;
  d.homey.drivers = { getDriver: () => ({ getDevices: () => [{ getData: () => ({ sn: house }),
    getLinkedGridObservation() { reads++; return { host: house, watts: 0, receivedAt: receipt, until: receipt + 5000 }; } }] }) };
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  const tick = async () => { [...d.timers.values()].find(row => row.interval).fn(); await settle(); };
  const reason = () => d.getDualCtEnergyDiagnostics().linkedPowerStatus;
  const checkpoint = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  now++; receipt = now; await tick();
  assert.equal(writes, 1); assert.equal(generatedTag, true); assert.equal(reads, 0);
  assert.equal(d.getCapabilityValue(cap), null); assert.equal(reason(), 'tag_protection_unconfirmed');
  acceptOptions = true; now += 60000; await tick();
  now++; receipt = now; await tick();
  assert.equal(writes, 2); assert.equal(generatedTag, false);
  assert.equal(d.getCapabilityValue(cap), 0); assert.equal(reason(), 'displaying_linked_watts');
  assert.equal(d.getCapabilityValue('measure_power'), null); assert.throws(() => d.gridPowerAbove('import', 100));
  now += 5000; await tick(); assert.equal(d.getCapabilityValue(cap), null); assert.equal(reason(), 'sample_expired');
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), checkpoint);
});


test('existing tile reapplies protection once even with manifest defaults visible and no resolved link', async t => {
  const cap = 'dual_ct_linked_grid_power';
  const d = new Driver(); enabled(d);
  d.values.set(cap, null);
  d.capOptions.set(cap, { preventTag: true, preventInsights: true });
  d.resolveLinkedHost = async () => null;
  const set = d.setCapabilityOptions.bind(d);
  let protectionWrites = 0;
  d.setCapabilityOptions = async (id, options) => {
    if (id === cap) protectionWrites++;
    return set(id, options);
  };
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  await d.adapter.refresh();
  assert.equal(d.getDualCtEnergyDiagnostics().linkedPowerStatus, 'link_unverified');
  assert.equal(protectionWrites, 1);
  assert.equal(d.getCapabilityValue(cap), null);
});


test('already-paired single-phase meter uses labelled relay for standard Power and preserves direct-only threshold cards and counters', async t => {
  const d = new Driver();
  const single = { ...contract, singlePhaseOnly: true };
  enabled(d, single);
  d.store.set('dualCtEnergySourceBinding', dualCtGridBinding({ account: dualCtAccountBinding(account), device: sn, grid: 'homey_property_grid', session: 'one' }, single));
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const host = 'ES21HOUSE0001';
  const power = 'dual_ct_preview_power.a_p1', amps = 'dual_ct_preview_current.a_p1', volts = 'dual_ct_preview_voltage.a_p1';
  let sample;
  d.resolveLinkedHost = async () => host;
  d.homey.drivers = { getDriver: () => ({ getDevices: () => [{ getData: () => ({ sn: host }), getLinkedGridObservation: () => sample }] }) };
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  const checkpoint = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  const render = async () => { await d.adapter.refresh(); await d.details.render(); await settle(); };
  const relay = meter => ({ host, watts: 15000, receivedAt: now, until: now + 5000, phaseOne: { meter, power: 15000, voltage: 234, current: 64 } });
  now++; sample = relay(sn); await render();
  assert.equal(d.getCapabilityValue(power), 15000); assert.equal(d.getCapabilityValue(amps), 64); assert.equal(d.getCapabilityValue(volts), 234);
  assert.equal(d.getDualCtEnergyDiagnostics().linkedPowerStatus, 'phase_relay_available');
  assert.equal(d.getCapabilityValue('dual_ct_preview_current.b_p1'), null);
  assert.equal(d.getCapabilityValue('measure_power'), 15000);
  assert.throws(() => d.gridPowerAbove('import', 100));
  const opts = d.getCapabilityOptions(amps);
  d.capOptions.set(amps, { ...opts, preventTag: false }); await render(); assert.equal(d.getCapabilityValue(amps), null);
  d.capOptions.set(amps, opts); await render(); assert.equal(d.getCapabilityValue(amps), 64);
  for (const watts of [-425, 0]) {
    now++; sample = relay(sn); sample.watts = watts; sample.phaseOne.power = watts; await render();
    assert.equal(d.getCapabilityValue('measure_power'), watts);
    assert.throws(() => d.gridPowerAbove('import', 0));
  }
  now++; sample = { ...relay(sn), phaseOne: undefined }; await render();
  assert.equal(d.getCapabilityValue('measure_power'), null);
  assert.equal(d.getCapabilityValue('dual_ct_linked_grid_power'), 15000);
  now++; sample = relay('ES81OFFICE001'); await render();
  for (const k of [power, amps, volts, 'measure_power', 'dual_ct_linked_grid_power']) assert.equal(d.getCapabilityValue(k), null);
  now++; sample = relay(sn); await render(); now += 5000; await render();
  for (const k of [power, amps, volts, 'measure_power']) assert.equal(d.getCapabilityValue(k), null);
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), checkpoint);
  now++; sample = relay(sn); await render();
  now++; d.subscriptions[0](payload(50), '/app/device/property/'+sn); await settle(); await render();
  assert.equal(d.getCapabilityValue('measure_power'), 50); assert.equal(d.getCapabilityValue(power), 50);
  assert.equal(d.getCapabilityValue(amps), null); assert.equal(d.getCapabilityValue('dual_ct_linked_grid_power'), null);
});

test('support readback retires direct CT1 at its deadline even before the SDK refresh', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const d = new Driver();
  const single = { ...contract, singlePhaseOnly: true, freshnessMs: 5000 };
  enabled(d, single);
  d.store.set('dualCtEnergySourceBinding', dualCtGridBinding({ account: dualCtAccountBinding(account), device: sn, grid: 'homey_property_grid', session: 'one' }, single));
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  now++;
  d.subscriptions[0](payload(125), '/app/device/property/' + sn);
  await settle(); await d.adapter.refresh();
  const checkpoint = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  const receipt = d.adapter.currentPowerObservation();
  assert.ok(receipt);
  now = receipt.validUntil - 1;
  assert.equal(d.getDualCtEnergyDiagnostics().linkedPowerStatus, 'direct_ct1_active');
  now++;
  assert.equal(d.getDualCtEnergyDiagnostics().linkedPowerStatus, 'direct_ct1_unavailable');
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), checkpoint);
  assert.throws(() => d.gridPowerAbove('import', 0));
});

test('relay: exact expiry queried by support before the next refresh reports the real withdrawal reason', async t => {
  let now=1000;t.mock.method(Date,'now',()=>now);
  const d=new Driver(), host='ES21HOUSE0001';
  const single={...contract,singlePhaseOnly:true};
  enabled(d,single);
  d.store.set('dualCtEnergySourceBinding',dualCtGridBinding({account:dualCtAccountBinding(account),device:sn,grid:'homey_property_grid',session:'one'},single));
  let sample=null;
  d.resolveLinkedHost=async()=>host;
  d.homey.drivers={getDriver:()=>({getDevices:()=>[{getData:()=>({sn:host}), getLinkedGridObservation:()=>sample}]})};
  await d.onInit();await settle();t.after(()=>d.onUninit());
  now++;sample={host,watts:350,receivedAt:now,until:now+5000,phaseOne:{meter:sn,power:350,current:2,voltage:235}};
  await d.adapter.refresh();
  assert.equal(d.getCapabilityValue('measure_power'),350);
  assert.equal(d.getDualCtEnergyDiagnostics().linkedPowerStatus,'phase_relay_available');
  now+=5000;
  const first=d.getDualCtEnergyDiagnostics().linkedPowerStatus;
  const second=d.getDualCtEnergyDiagnostics().linkedPowerStatus;
  await d.adapter.refresh();
  assert.equal(d.getCapabilityValue('measure_power'),null);
  assert.equal(first,'sample_expired');assert.equal(second,'sample_expired');
});

test('240 alternating relay source and timing transitions preserve the accounting checkpoint and direct-only Flow inputs', async t => {
  let now=1000;t.mock.method(Date,'now',()=>now);
  const d=new Driver(), host='ES21HOUSE0001';
  const single={...contract,singlePhaseOnly:true};
  enabled(d,single);
  d.store.set('dualCtEnergySourceBinding',dualCtGridBinding({account:dualCtAccountBinding(account),device:sn,grid:'homey_property_grid',session:'one'},single));
  let sample=null;
  d.resolveLinkedHost=async()=>host;
  d.homey.drivers={getDriver:()=>({getDevices:()=>[{getData:()=>({sn:host}), getLinkedGridObservation:()=>sample}]})};
  await d.onInit();await settle();t.after(()=>d.onUninit());
  const checkpoint = structuredClone([...d.store.entries()]);
  const powers = [0, -1, 1, -470, 880, 14999];
  const modes = ['labelled','expired','other_meter','unlabelled','no_packet','future'];
  let seed=49312;
  function random(n) { seed=(Math.imul(seed,1664525)+1013904223)>>>0; return Math.floor(seed/4294967296*n); }
  const counts={};
  for(let i=0;i<240;i++) {
    now+=100;
    const mode=modes[random(modes.length)], watts=powers[random(powers.length)];
    counts[mode]=(counts[mode]||0)+1;
    const time=now+(mode==='expired'?-5000:mode==='future'?1:0);
    sample={host,watts,receivedAt:time,until:time+5000,
      phaseOne:{meter:mode==='other_meter'?'ES81SYNTHOFFICE':sn,power:watts,current:1,voltage:235}};
    if(mode==='unlabelled')delete sample.phaseOne;
    if(mode==='no_packet')sample=null;
    await d.adapter.refresh();
    assert.equal(d.getCapabilityValue('measure_power'),mode==='labelled'?watts:null,'standard '+mode+' '+i);
    assert.equal(d.getCapabilityValue('dual_ct_linked_grid_power'),['labelled','unlabelled'].includes(mode)?watts:null,'linked '+mode+' '+i);
    assert.throws(()=>d.gridPowerAbove('import',0));
    assert.deepEqual([...d.store.entries()],checkpoint);
  }
  assert.equal(Object.keys(counts).length,modes.length);
});

test('cold House relay crosses the shared router, physical monitor and paired Energy tile without direct CT1', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const meter = 'ES81HOUSE0001';
  const host = 'ES21HOUSE0001';
  const member = 'ES21MEMBER001';
  const { EcoFlowAppMqtt } = require('../.homeybuild/lib/EcoFlowAppMqtt');
  const router = new EcoFlowAppMqtt({ client: {} });
  // Network and Homey SDK boundaries only. Real routing, delivery metadata, parser and tile projection.
  router.client = { connected: true };
  router.connectionEpoch = 1;
  router.userId = 'synthetic';
  router.transport = {
    owner: () => ({}), ready: () => true, release() {}, unsubscribe() {},
    subscribe: (topic, _owner, ack) => ack(null, [{ topic, qos: 0 }]),
  };
  const api = {
    subscribeAppRealtime: async (address, handler) => { router.subscribe(address, handler); return true; },
    unsubscribeAppRealtime: (address, handler) => router.unsubscribe(address, handler),
    getAppRealtimeDiagnostics: address => router.getDeliveryDiagnostics(address),
  };
  const makeUnit = address => {
    const unit = new PhysicalUnit();
    unit.getData = () => ({ sn: address });
    unit.homey.app = api;
    unit.getAvailable = () => unit.available;
    unit.removeCapability = async key => { unit.values.delete(key); };
    unit.log = () => {};
    unit.error = () => {};
    unit.setWarning = async () => {};
    return unit;
  };
  const main = makeUnit(host);
  const peer = makeUnit(member);
  const d = new Driver();
  d.homey.app = api;
  d.getData = () => ({ sn: meter });
  d.homey.drivers = { getDriver: () => ({ getDevices: () => [peer, main] }) };
  d.resolveLinkedHost = async () => host;
  const single = { ...contract, singlePhaseOnly: true };
  enabled(d, single);
  d.store.set('dualCtEnergySourceBinding', dualCtGridBinding({
    account: dualCtAccountBinding(account), device: meter, grid: 'homey_property_grid', session: 'one',
  }, single));
  const meta = { retain: false, dup: false };
  const property = address => '/app/device/property/' + address;
  const packet = (address, watts) => nested(1, Buffer.concat([
    nested(1, nested(16, Buffer.concat([nested(3, Buffer.from(meter)), scalar(4, watts), scalar(16, watts)]))),
    int(8, 254), int(9, 39), nested(25, Buffer.from(address)),
  ]));
  await peer.onInit(); await d.onInit(); await settle();
  t.after(async () => { await d.onUninit(); await main.onUninit(); await peer.onUninit(); });
  const checkpoint = structuredClone([...d.store.entries()]);
  now++;
  router.onMessage(property(host), packet(host, 200), meta); // Main monitor registers later.
  await main.onInit();
  router.onMessage('/app/synthetic/' + host + '/thing/property/get_reply', packet(host, 17), meta);
  router.onMessage(property(member), packet(member, 91), meta);
  await d.adapter.refresh();
  assert.equal(d.getCapabilityValue('measure_power'), null);
  now++;
  router.onMessage(property(host), packet(host, -73), meta);
  await d.adapter.refresh();
  assert.equal(d.getCapabilityValue('measure_power'), -73);
  assert.equal(d.available, true);
  d.getAvailable = () => d.available;
  const diag = d.getDualCtEnergyDiagnostics();
  assert.equal(diag.condition, 'relay');
  assert.equal(diag.linkedPowerStatus, 'phase_relay_available');
  assert.equal(diag.linkedRelay.transport.propertyFrames, 1);
  assert.equal(diag.linkedRelay.transport.replyFrames, 1);
  assert.equal(diag.linkedRelay.monitor.eligiblePropertyCallbacks, 1);
  assert.equal(diag.linkedRelay.monitor.labelledFrames, 1);
  assert.equal(diag.linkedRelay.monitor.cache, 'same_meter');
  assert.throws(() => d.gridPowerAbove('export', 0));
  now += 5000;
  await d.adapter.refresh();
  assert.equal(d.available, false);
  assert.equal(d.getCapabilityValue('measure_power'), null);
  assert.deepEqual([...d.store.entries()], checkpoint);
  assert.equal(d.getDualCtEnergyDiagnostics().condition, 'unavailable');
  d.getAvailable = () => true;
  assert.equal(d.getDualCtEnergyDiagnostics().condition, 'no_watts');
  d.getAvailable = () => d.available;
  now++;
  router.onMessage(property(host), packet(host, 0), meta);
  await d.adapter.refresh();
  assert.equal(d.getCapabilityValue('measure_power'), 0);
  assert.equal(d.getDualCtEnergyDiagnostics().condition, 'relay');
  now++;
  router.onMessage(property(meter), payload(50), meta);
  await settle(); await d.adapter.refresh();
  assert.equal(d.getCapabilityValue('measure_power'), 50);
  assert.equal(d.getDualCtEnergyDiagnostics().linkedPowerStatus, 'direct_ct1_active');
  assert.equal(d.getDualCtEnergyDiagnostics().condition, 'direct');
});

function paired421(readFirmware) {
  const d = new Driver();
  enabled(d, null, readFirmware);
  d.setWarning = async message => { d.warning = message; };
  d.unsetWarning = async () => { d.warning = null; };
  d.homey.__ = key => key;
  // Frozen 2.0.5 hash inputs, independent of the current contract resolver.
  const oldBinding = require('node:crypto').createHash('sha256').update(JSON.stringify([
    dualCtAccountBinding(account), sn, 'homey_property_grid', 'dual_ct_421_10041_ct1_receipt_v1',
    '1.0.0.41', 'ct1', 'A', 'W', 'positive', 'verified_live_receipt_estimate', 'omitted_zero_candidate', true, 5000,
  ])).digest('hex');
  d.store.set('dualCtEnergySourceBinding', oldBinding);
  d.store.set(DUAL_CT_ENERGY_CHECKPOINT_KEY, makeDualCtEnergyCheckpoint(oldBinding, 'verified_live_receipt_estimate', 17, 1255.8, 190.2));
  d.values.set('meter_power.imported', 1.256); d.values.set('meter_power.exported', 0.190);
  return d;
}

test('421 .52 resumes the precise .41 checkpoint, never bills the outage, and can return to .41', async t => {
  let now = 100000, version = '1.0.0.52';
  t.mock.method(Date, 'now', () => now);
  const d = paired421(async () => version);
  const checkpoint = () => d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);
  const original = structuredClone(checkpoint());
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  assert.equal(d.subscriptions.length, 1);
  const send = async (watts, ms) => {
    now += ms; d.subscriptions.at(-1)(payload(watts, false), '/app/device/property/' + sn); await settle();
  };
  await send(3600, 1000);
  assert.equal(d.available, true); assert.equal(d.getCapabilityValue('measure_power'), 3600);
  assert.deepEqual(checkpoint(), original);
  await send(3600, 2000);
  assert.equal(checkpoint().importedWh, 1257.8); assert.equal(checkpoint().exportedWh, 190.2);
  now += 5000; await d.adapter.refresh(); await settle();
  assert.equal(d.getCapabilityValue('measure_power'), null);
  await send(-3600, 1); // Delivery gap clears the former anchor.
  await send(-3600, 1000); await send(-3600, 1000);
  assert.equal(checkpoint().exportedWh, 191.2); assert.equal(checkpoint().revision, 19);
  assert.equal(checkpoint().binding, original.binding);
  const last = structuredClone(checkpoint());
  version = '1.0.0.41'; now += 600000;
  await d.connect(); await settle(); await send(1000, 1);
  assert.deepEqual(checkpoint(), last); assert.equal(d.getCapabilityValue('measure_power'), 1000);
});

test('future firmware only displays fresh labelled House relay watts with unchanged checkpoint and no direct alerts', async t => {
  let now = 10000, sample, version = '1.0.0.53';
  t.mock.method(Date, 'now', () => now);
  const host = 'ES21HOUSE0001', d = paired421(async () => version);
  const original = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  d.resolveLinkedHost = async () => host;
  d.homey.drivers = { getDriver: () => ({ getDevices: () => [{ getData: () => ({ sn: host }), getLinkedGridObservation: () => sample }] }) };
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  assert.equal(d.warning, 'dual_ct_energy.firmwarePending');
  assert.equal(d.subscriptions.length, 0); assert.equal(d.available, false);
  const render = async () => { await d.adapter.refresh(); await settle(); };
  for (const meter of [null, 'OFFICEMETER01', sn]) {
    now++;
    sample = { host, watts: -250, receivedAt: now, until: now + 5000,
      phaseOne: meter ? { meter, power: -250, voltage: 240, current: -1 } : undefined };
    await render();
    if (!meter) assert.equal(d.getDualCtEnergyDiagnostics().linkedPowerStatus, 'waiting_for_meter_field');
    assert.equal(d.getCapabilityValue('measure_power'), meter === sn ? -250 : null);
    assert.equal(d.available, meter === sn);
  }
  assert.throws(() => d.gridPowerAbove('export', 1));
  for (const channel of ['ct1', 'ct2']) assert.equal(d.currentBelowObservation(channel, now), null);
  for (let i = 0; i < 2; i++) await d.adapter.observe(payload(3600, false), '/app/device/property/' + sn, ++now);
  now += 5000; await render(); assert.equal(d.getCapabilityValue('measure_power'), null); assert.equal(d.available, false);
  assert.equal(d.writes.some(row => row[0] === 'store' && row[1] === DUAL_CT_ENERGY_CHECKPOINT_KEY), false);
  version = '1.0.0.52'; await d.connect(); await settle();
  assert.equal(d.warning, null); assert.equal(d.subscriptions.length, 1);
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), original);
});

test('a firmware update cannot bypass ownership, invalid checkpoint, counter rollback, mode or consent guards', async () => {
  for (const fw of ['1.0.0.52', '1.0.0.53']) for (const key of ['binding', 'account', 'rollback', 'corrupt', 'missing', 'trial', 'consent']) {
    const d = paired421(async () => fw);
    if (key === 'binding') d.store.set('dualCtEnergySourceBinding', '1'.repeat(64));
    if (key === 'account') d.store.set('dualCtEnergyAccountBinding', '2'.repeat(64));
    if (key === 'rollback') d.values.set('meter_power.exported', 0.191);
    if (key === 'corrupt') d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY).revision++;
    if (key === 'missing') d.store.delete(DUAL_CT_ENERGY_CHECKPOINT_KEY);
    if (key === 'trial') d.store.set('dualCtEnergyMode', 'three_phase_community');
    if (key === 'consent') d.store.delete('dualCtEnergyConsent');
    const previous = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
    await d.onInit(); await settle();
    assert.equal(d.subscriptions.length, 0, fw + key); assert.notEqual(d.available, true);
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), previous);
    await d.onUninit();
  }
});

test('a live .41 to .52 identity change retires the old subscription and starts a new integration interval', async t => {
  let version = '1.0.0.41', now = 20000;
  t.mock.method(Date, 'now', () => now);
  const d = paired421(async () => version);
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  const original = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  const first = d.subscriptions[0], topic = '/app/device/property/' + sn;
  first(payload(3600, false), topic); await settle();
  assert.equal(d.getCapabilityValue('measure_power'), 3600);
  now += 1000; version = '1.0.0.52';
  await d.context.refresh(); await d.adapter.refresh(); await settle();
  assert.equal(d.adapter.diagnostics().active, false);
  assert.equal(d.getCapabilityValue('measure_power'), null);
  await d.connect(); await settle();
  assert.ok(d.detached.includes(first));
  now += 1000; first(payload(5000, false), topic); await settle();
  assert.equal(d.getCapabilityValue('measure_power'), null);
  now += 1000; d.subscriptions[1](payload(-500, false), topic); await settle();
  assert.equal(d.getCapabilityValue('measure_power'), -500);
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), original);
});

test('short direct gap after a long healthy run uses the already verified labelled relay on the first tick', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const host = 'ES21HOUSE0001';
  const d = paired421(async () => '1.0.0.52');
  const proofs = [];
  let sample = null;
  d.resolveLinkedHost = async () => { proofs.push(now); return host; };
  const unit = { getData: () => ({ sn: host }), getLinkedGridObservation: () => sample };
  d.homey.drivers = { getDriver: () => ({ getDevices: () => [unit] }) };
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  const tick = async () => { [...d.timers.values()].find(x => x.interval).fn(); await settle(); };
  const direct = () => d.subscriptions[0](payload(3600, false), '/app/device/property/' + sn);
  // Three minutes of continuous direct metering with live ES21 frames in the background.
  for (let second = 1; second <= 180; second++) {
    now += 1000;
    sample = { host, watts: -200, receivedAt: now, until: now + 5000, phaseOne: { meter: sn, power: -200 } };
    if (second % 3 === 0) { direct(); await settle(); }
    await tick();
  }
  const checkpoint = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  assert.equal(checkpoint.importedWh, 1255.8 + 177);
  assert.equal(d.getCapabilityValue('measure_power'), 3600);
  now += 4200;
  sample = { ...sample, receivedAt: now, until: now + 5000 };
  await tick();
  assert.equal(d.getCapabilityValue('measure_power'), 3600, 'prefer direct before expiry');
  now += 800;
  await tick();
  assert.equal(d.getCapabilityValue('measure_power'), -200, 'first gap tick, no wait for another frame');
  assert.equal(d.available, true);
  assert.equal(d.getDualCtEnergyDiagnostics().linkedPowerStatus, 'phase_relay_available');
  assert.throws(() => d.gridPowerAbove('export', 0));
  assert.equal(d.adapter.currentPowerObservation(now), null);
  assert.deepEqual(proofs, [100000, 160000, 220000, 280000]);
  // A late direct upload breaks the integration anchor, then the next fresh one restores it.
  now += 100; direct(); await settle();
  assert.equal(d.getCapabilityValue('measure_power'), -200);
  now += 1000; direct(); await settle();
  assert.equal(d.getCapabilityValue('measure_power'), 3600);
  assert.equal(d.getCapabilityValue('dual_ct_linked_grid_power'), null);
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), checkpoint);
  now += 1000; direct(); await settle();
  assert.equal(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY).importedWh, checkpoint.importedWh + 1);
});

async function renewalHarness(t, resolve) {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const host = 'ES21HOUSE0001';
  const d = paired421(async () => '1.0.0.52');
  const checks = [];
  let sample = null;
  const unit = { getData: () => ({ sn: host }), getLinkedGridObservation: () => sample };
  const units = [unit];
  d.homey.drivers = { getDriver: () => ({ getDevices: () => units }) };
  d.resolveLinkedHost = async () => {
    checks.push((now - 100000) / 1000);
    return resolve(checks.length, host);
  };
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  const tick = [...d.timers.values()].find(x => x.interval).fn;
  async function step(ms, direct = false, meter = sn) {
    now += ms;
    if (meter) sample = { host, watts: -220, receivedAt: now, until: now + 5000, phaseOne: { meter, power: -220 } };
    if (direct) { d.subscriptions[0](payload(3600, false), '/app/device/property/' + sn); await settle(); }
    tick(); await settle();
  }
  return { d, checks, step, units, power: () => d.getCapabilityValue('measure_power'),
    checkpoint: () => structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY)) };
}

test('one failed renewal recovers during five minutes of healthy CT1, before the first gap', async t => {
  const { d, checks, step, power, checkpoint } = await renewalHarness(t, (count, host) => count === 2 ? null : host);
  for (let i = 1; i <= 100; i++) await step(3000, true);
  assert.deepEqual(checks, [0, 60, 120, 180, 240, 300]);
  const before = checkpoint();
  await step(4000);
  assert.equal(power(), 3600);
  await step(1000, false, null);
  assert.equal(power(), -220);
  assert.equal(d.available, true);
  assert.throws(() => d.gridPowerAbove('export', 0));
  await step(1000, true);
  await step(1000, true);
  assert.equal(power(), 3600);
  assert.deepEqual(checkpoint(), before);
  await step(1000, true);
  assert.equal(checkpoint().importedWh, before.importedWh + 1);
  assert.equal(checkpoint().exportedWh, before.exportedWh);
});

test('a recovered link needs a new same-meter sample and cannot bridge the failed proof', async t => {
  const { d, checks, step, power, checkpoint } = await renewalHarness(t, (count, host) => {
    if (count === 2) throw Object.assign(Error('rate limited'), { code: 429 });
    return host;
  });
  for (let i = 0; i < 40; i++) await step(3000, true);
  assert.deepEqual(checks, [0, 60, 120]);
  const before = checkpoint();
  // The sample received at the instant of re-verification is ineligible.
  assert.equal(d.readLinkedGrid(Date.now()), null);
  await step(5000, false, 'ES81OFFICE001');
  assert.equal(power(), null);
  await step(100);
  assert.equal(power(), -220);
  await step(5000, false, null);
  assert.equal(power(), null);
  assert.deepEqual(checkpoint(), before);
});

test('healthy CT1 backs off failed rechecks, stops after three retries, and still checks on demand', async t => {
  const { checks, step, power } = await renewalHarness(t, (count, host) => {
    if (count > 1 && count <= 5) throw Error('timeout');
    return host;
  });
  for (let i = 0; i < 200; i++) await step(3000, true);
  assert.deepEqual(checks, [0, 60, 120, 240, 480]);
  assert.equal(power(), 3600);
  await step(5000);
  assert.equal(checks.length, 6);
  assert.equal(power(), null);
  await step(1000);
  assert.equal(power(), -220);
});

test('account reset, missing or ambiguous monitor and unprotected tile block proactive retries', async t => {
  for (const change of ['reset', 'missing', 'duplicate', 'unprotected']) {
    await t.test(change, async t => {
      const { d, checks, step, units } = await renewalHarness(t, (count, host) => count === 2 ? null : host);
      for (let i = 0; i < 20; i++) await step(3000, true);
      if (change === 'reset') d.homey.settings.emit('unset', 'accessKey');
      if (change === 'missing') units.length = 0;
      if (change === 'duplicate') units.push(units[0]);
      if (change === 'unprotected') d.capOptions.set('dual_ct_linked_grid_power', { preventTag: false });
      for (let i = 0; i < 20; i++) await step(3000, true);
      assert.deepEqual(checks, [0, 60]);
    });
  }
});

test('support distinguishes the published linked tile from a new unprojected same-meter frame', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const d = paired421(async () => '1.0.0.52');
  const host = 'ES21HOUSE0001';
  let sample = null;
  d.resolveLinkedHost = async () => host;
  const unit = { getData: () => ({ sn: host }), getLinkedGridObservation: () => sample };
  d.homey.drivers = { getDriver: () => ({ getDevices: () => [unit] }) };
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  const reason = () => d.getDualCtEnergyDiagnostics().linkedPowerStatus;
  now++;
  sample = { host, watts: 90, receivedAt: now, until: now + 5000 };
  await d.adapter.refresh();
  assert.equal(reason(), 'displaying_linked_watts');
  assert.equal(d.getCapabilityValue('measure_power'), null);
  const writes = d.writes.length;
  now++;
  sample = { ...sample, receivedAt: now, until: now + 5000, phaseOne: { meter: sn, power: 90 } };
  assert.equal(reason(), 'eligible_awaiting_display', 'same numeric watts cannot qualify the prior net-only display');
  assert.equal(d.writes.length, writes);
  await d.adapter.refresh();
  assert.equal(d.getCapabilityValue('measure_power'), 90);
  assert.equal(reason(), 'phase_relay_available');
  now++;
  sample = { host, watts: 0, receivedAt: now, until: now + 5000 };
  assert.equal(reason(), 'eligible_awaiting_display');
  await d.adapter.refresh();
  assert.equal(reason(), 'displaying_linked_watts');
  assert.equal(d.getCapabilityValue('measure_power'), null);
  assert.throws(() => d.gridPowerAbove('import', 0));
});

test('healthy CT1 does not poll for an unverified, missing or duplicated relay monitor', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const host = 'ES21HOUSE0001';
  for (const mode of ['unverified', 'absent', 'duplicate']) {
    const d = paired421(async () => '1.0.0.52');
    let proofs = 0;
    d.resolveLinkedHost = async () => { proofs++; return mode === 'unverified' ? null : host; };
    const unit = { getData: () => ({ sn: host }), getLinkedGridObservation: () => null };
    const units = mode === 'absent' ? [] : mode === 'duplicate' ? [unit, unit] : [unit];
    d.homey.drivers = { getDriver: () => ({ getDevices: () => units }) };
    await d.onInit(); await settle();
    try {
      now += 60000;
      d.subscriptions[0](payload(0, false), '/app/device/property/' + sn);
      await settle();
      const tick = [...d.timers.values()].find(x => x.interval).fn;
      tick(); await settle(); now++; tick(); await settle();
      assert.equal(d.getCapabilityValue('measure_power'), 0, mode);
      assert.equal(proofs, 1, mode);
    } finally { await d.onUninit(); }
  }
});

test('a failed renewal withdraws displayed relay watts as soon as the lookup finishes, even between ticks', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const d = paired421(async () => '1.0.0.52');
  const host = 'ES21HOUSE0001';
  let sample = null;
  d.resolveLinkedHost = async () => host;
  const unit = { getData: () => ({ sn: host }), getLinkedGridObservation: () => sample };
  d.homey.drivers = { getDriver: () => ({ getDevices: () => [unit] }) };
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  const checkpoint = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  let finish;
  d.resolveLinkedHost = () => new Promise(resolve => { finish = resolve; });
  now += 60000;
  sample = { host, watts: 160, receivedAt: now, until: now + 5000, phaseOne: { meter: sn, power: 160 } };
  [...d.timers.values()].find(x => x.interval).fn();
  await settle();
  assert.equal(d.getCapabilityValue('measure_power'), 160);
  assert.equal(d.available, true);
  now += 125;
  finish(null);
  await settle();
  assert.equal(d.getCapabilityValue('measure_power'), null);
  assert.equal(d.getCapabilityValue('dual_ct_linked_grid_power'), null);
  assert.equal(d.available, false);
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), checkpoint);
});

test('meter research reads only the published direct 421 checkpoint and never promotes CT2, 773 or 997', async t => {
  let now = 100000, seq = 0, active = true;
  t.mock.method(Date, 'now', () => now);
  const d = paired421(async () => '1.0.0.52');
  d.displaySettings.display_ct2 = 'three_phase';
  d.displaySettings.ct2_flow_import_sign = 'positive';
  await d.onInit(); await settle();
  t.after(() => d.onUninit());
  const send = async bytes => {
    d.subscriptions.at(-1)(bytes, '/app/device/property/' + sn, {
      receivedAt: now, receivedMonoMs: now, connectionEpoch: 3, isCurrent: () => active, retained: false, duplicate: false,
    });
    await settle();
  };
  assert.equal(d.getCounterReference(now, 3), null);
  await send(payload(3600, false, ++seq));
  const first = d.getCounterReference(now, 3);
  assert.equal(first.importedWh, 1255.8);
  assert.equal(first.exportedWh, 190.2);
  assert.equal(first.firmware, '1.0.0.52');
  assert.equal(first.wiring, 'single_phase');
  assert.equal(d.getCounterReference(now, 2), null);
  const saved = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  const meter = Buffer.concat([scalar(4, 123456), scalar(6, 1000), scalar(7, 122456)]);
  for (const watts of [-2000, 0, 4500, -400]) {
    now += 300;
    const body = Buffer.concat([scalar(998, watts), scalar(991, watts), scalar(992, 0), scalar(993, 0),
      nested(773, meter), nested(997, meter)]);
    await send(nested(1, Buffer.concat([nested(1, body), int(8, 254), int(9, 21), int(14, ++seq)])));
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved);
    assert.equal(d.getCounterReference(now, 3).receivedAt, first.receivedAt);
    assert.equal(d.getCapabilityValue('measure_power'), 3600);
    assert.equal(d.getCapabilityValue('meter_power.imported'), 1.256);
  }
  await send(payload(3600, false, ++seq));
  const second = d.getCounterReference(now, 3);
  assert.equal(second.scope, first.scope);
  assert.equal(second.importedWh, 1257);
  assert.equal(second.exportedWh, first.exportedWh);
  const writes = d.writes.length;
  active = false; assert.equal(d.getCounterReference(now, 3), null);
  active = true; assert.equal(d.getCounterReference(now + 5000, 3), null);
  d.values.set('meter_power.exported', 500);
  assert.equal(d.getCounterReference(now, 3), null);
  d.values.set('meter_power.exported', 0.190);
  assert.equal(d.writes.length, writes);
  now += 5000; await send(payload(3600, false, ++seq));
  assert.equal(d.getCounterReference(now, 3), null);
  now += 1000; await send(payload(-3600, false, ++seq));
  assert.notEqual(d.getCounterReference(now, 3).scope, first.scope);
  assert.equal(d.getCounterReference(now, 3).importedWh, second.importedWh);
});

for (const importW of [3600, -3600]) test(`paired .52 direct CT1 and optional research share one stream at ${importW} W without a second writer`, async t => {
  const { DualCtResearch } = require('../.homeybuild/lib/dualCtResearch');
  let now = 100000, handler;
  t.mock.method(Date, 'now', () => now);
  const d = paired421(async () => '1.0.0.52');
  const topic = '/app/device/property/' + sn;
  await d.onInit(); await settle();
  t.after(() => d.onUninit());
  const capture = new DualCtResearch({
    now: () => now, previewEnabled: true, counterPreviewEnabled: true, timeZone: () => 'Europe/London',
    timer: () => 1, cancel() {}, unsubscribe() {},
    list: async () => [{ sn, shared: false, productName: '421', modelCodes: [{ field: 'productType', code: 421 }] }],
    subscribe: async (_, listener) => { handler = listener; return true; },
    counterReference: (address, at, epoch) => address === sn ? d.getCounterReference(at, epoch) : null,
  });
  await capture.start(); t.after(() => capture.stop());
  const initial = d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);
  for (let i = 0; i <= 6; i++) {
    now += 1000;
    const imported = 10000 + (importW > 0 ? i : 0);
    const exported = 20000 + (importW < 0 ? i : 0);
    const record = Buffer.concat([scalar(4, imported), scalar(6, exported), scalar(7, imported - exported)]);
    const measurements = Buffer.concat([scalar(515, importW), scalar(962, importW), scalar(963, 0), scalar(772, 0),
      scalar(998, -800), scalar(991, -800), scalar(992, 0), scalar(993, 0), nested(773, record)]);
    const bytes = nested(1, Buffer.concat([nested(1, measurements), int(8, 254), int(9, 21), int(14, 1 + i)]));
    const receipt = { receivedAt: now, receivedMonoMs: now, retained: false, duplicate: false, connectionEpoch: 2, isCurrent: () => true };
    if (i % 2) handler(bytes, topic, receipt);
    d.subscriptions.at(-1)(bytes, topic, receipt);
    if (!(i % 2)) handler(bytes, topic, receipt);
    await settle();
  }
  const row = capture.previewSnapshot().diagnosticSnapshot.nativeComparison[0];
  assert.equal(row.status, 'compared');
  assert.equal(row.interval.elapsedMs, 5000);
  assert.equal(row.interval.startSkewMs, 1000);
  assert.equal(row.interval.endSkewMs, 1000);
  assert.equal(row.interval[importW > 0 ? 'import' : 'export'].nativeWh, 5);
  assert.ok(Math.abs(row.interval.import.differenceWh) < 1e-9);
  assert.ok(Math.abs(row.interval.export.differenceWh) < 1e-9);
  const last = d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);
  assert.equal(last.revision, initial.revision + 6);
  assert.equal(last.importedWh - initial.importedWh, importW > 0 ? 6 : 0);
  assert.equal(last.exportedWh - initial.exportedWh, importW < 0 ? 6 : 0);
  assert.equal(last.binding, initial.binding);
  assert.equal(d.getCapabilityValue('measure_power'), importW);
});

for (const threePhase of [false, true]) {
  test(`CT1 ${threePhase ? 'three-phase net' : 'single-phase'} reversal splits signed energy once, independent of CT2`, async t => {
    let now = 100000;
    t.mock.method(Date, 'now', () => now);
    const d = threePhase ? new Driver() : paired421(async () => '1.0.0.52');
    if (threePhase) enabledCommunity(d);
    d.displaySettings.display_ct2 = 'three_phase';
    d.displaySettings.ct2_flow_import_sign = 'positive';
    await d.onInit(); await settle(); t.after(() => d.onUninit());
    const checkpoint = () => d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);
    const start = structuredClone(checkpoint());
    for (const net of [3600, 3600, -1800, -1800, 0, 0, 3600]) {
      now += 3000;
      const [a, b, c] = threePhase ? [net + 300, -500, 200] : [net, 0, 0];
      const fields = [[962, a], [963, b], [772, c], [515, net],
        [991, 30000], [992, -20000], [993, 10000], [998, 20000]];
      const frame = nested(1, Buffer.concat([nested(1, Buffer.concat(fields.map(([f, v]) => scalar(f, v)))),
        int(8, 254), int(9, 21), int(14, ++sequence)]));
      d.subscriptions.at(-1)(frame, '/app/device/property/' + sn);
      await settle();
      assert.equal(d.getCapabilityValue('measure_power'), net);
    }
    // The 3 s reversal crosses zero at 2 s, adding 1 Wh import and 0.25 Wh export.
    assert.ok(Math.abs(checkpoint().importedWh - start.importedWh - 5.5) < 1e-8);
    assert.ok(Math.abs(checkpoint().exportedWh - start.exportedWh - 2.5) < 1e-8);
    if (threePhase) assert.equal(d.getDualCtCommunityFeedback().hardwareValidated, false);
  });
}

test('an active same-meter relay replaces older CT1 details together and never leads the published Power tile', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const d = paired421(async () => '1.0.0.52');
  const host = 'ES21HOUSE0001';
  let sample;
  const unit = { getData: () => ({ sn: host }), getLinkedGridObservation: () => sample };
  d.resolveLinkedHost = async () => host;
  d.homey.drivers = { getDriver: () => ({ getDevices: () => [unit] }) };
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  const power = 'dual_ct_preview_power.a_p1';
  const direct = async watts => { d.subscriptions[0](payload(watts, false), '/app/device/property/' + sn); await settle(); };
  const tick = async () => { [...d.timers.values()].find(x => x.interval).fn(); await settle(); };
  const linked = watts => ({ host, watts, receivedAt: now, until: now + 5000, phaseOne: { meter: sn, power: watts } });
  now += 100; await direct(600);
  const checkpoint = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  assert.equal(d.getCapabilityValue(power), 600);
  now += 4999; sample = linked(-200); await tick();
  assert.equal(d.getCapabilityValue(power), 600);
  now++; await tick();
  assert.equal(d.getCapabilityValue('measure_power'), -200);
  assert.equal(d.getCapabilityValue(power), -200);
  assert.throws(() => d.gridPowerAbove('export', 0));
  now++; sample = linked(100);
  assert.equal(d.adapter.currentLinkedPhaseOne(sn), null, 'a new cache entry has not been projected yet');
  await tick();
  assert.equal(d.getCapabilityValue('measure_power'), 100);
  assert.equal(d.getCapabilityValue(power), 100);
  now += 100; await direct(500);
  assert.equal(d.getCapabilityValue('measure_power'), 100, 'boundary report cannot resume direct billing');
  now += 1000; await direct(400);
  assert.equal(d.getCapabilityValue('measure_power'), 400);
  assert.equal(d.getCapabilityValue(power), 400);
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), checkpoint);
});

test('single-phase CT1 detail cannot race ahead of a held direct write or accept a duplicate sequence', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const d = paired421(async () => '1.0.0.52');
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  const phase = 'dual_ct_preview_power.a_p1';
  const send = (watts, seq) => d.subscriptions[0](payload(watts, false, seq), '/app/device/property/' + sn);
  send(100, 10); await settle();
  assert.equal(d.getCapabilityValue(phase), 100);
  const saved = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  now += 1000; send(200, 10); await settle();
  assert.equal(d.getCapabilityValue('measure_power'), 100);
  assert.equal(d.getCapabilityValue(phase), 100);
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved);
  const entered = deferredSdk(); const release = deferredSdk(); const write = d.setCapabilityValue.bind(d);
  d.setCapabilityValue = async (key, value) => {
    if (key === 'measure_power' && value === -300) { entered.resolve(); await release.promise; }
    return write(key, value);
  };
  now += 1000; send(-300, 11);
  try {
    await entered.promise; await settle();
    assert.equal(d.getCapabilityValue('measure_power'), 100);
    assert.equal(d.getCapabilityValue(phase), 100);
  } finally { release.resolve(); await settle(); }
  assert.equal(d.getCapabilityValue(phase), -300);
  assert.equal(d.getCapabilityValue('measure_power'), -300);
});

test('verified relay arrival between ticks wakes the existing meter, ignores net-only authority and detaches on shutdown', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const d = paired421(async () => '1.0.0.52');
  const host = 'ES21HOUSE0001';
  let sample; const listeners = new Set();
  const unit = { getData: () => ({ sn: host }), getLinkedGridObservation: () => sample,
    onLinkedGridChange: fn => { listeners.add(fn); return () => listeners.delete(fn); } };
  d.resolveLinkedHost = async () => host;
  d.homey.drivers = { getDriver: () => ({ getDevices: () => [unit] }) };
  await d.onInit(); await settle(); t.after(() => d.onUninit());
  const saved = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
  const wake = [...listeners][0];
  assert.equal(listeners.size, 1);
  now += 10; sample = { host, watts: 150, receivedAt: now, until: now + 5000 };
  wake(); await settle();
  assert.equal(d.getCapabilityValue('measure_power'), null);
  now += 50; sample = { host, watts: 0, receivedAt: now, until: now + 5000, phaseOne: { meter: sn, power: 0 } };
  wake(); await settle();
  assert.equal(d.getCapabilityValue('measure_power'), 0);
  assert.equal(d.getCapabilityValue('dual_ct_preview_power.a_p1'), 0);
  assert.throws(() => d.gridPowerAbove('import', 0));
  assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), saved);
  now++; d.subscriptions[0](payload(-400, false), '/app/device/property/' + sn); await settle();
  const writes = d.writes.length;
  for (let i = 0; i < 100; i++) wake();
  await settle();
  assert.equal(d.writes.length, writes);
  assert.equal(d.getCapabilityValue('measure_power'), -400);
  await d.onUninit(); await settle();
  assert.equal(listeners.size, 0);
  const stopped = d.writes.length;
  wake(); await settle();
  assert.equal(d.writes.length, stopped);
});

for (const held of [null, -300]) {
  test(`a held ${held === null ? 'clear' : 'replacement'} cannot leave relay watts available or advance Phase 1 before direct publication`, async t => {
    let now = 100000;
    t.mock.method(Date, 'now', () => now);
    const d = paired421(async () => '1.0.0.52');
    const host = 'ES21HOUSE0001';
    let sample; let wake;
    const unit = { getData: () => ({ sn: host }), getLinkedGridObservation: () => sample,
      onLinkedGridChange: fn => { wake = fn; return () => { wake = undefined; }; } };
    d.resolveLinkedHost = async () => host;
    d.homey.drivers = { getDriver: () => ({ getDevices: () => [unit] }) };
    await d.onInit(); await settle(); t.after(() => d.onUninit());
    const phase = 'dual_ct_preview_power.a_p1';
    now = 100010;
    sample = { host, watts: 150, receivedAt: now, until: now + 5000, phaseOne: { meter: sn, power: 150 } };
    wake(); await settle();
    assert.equal(d.getCapabilityValue('measure_power'), 150);
    assert.equal(d.getCapabilityValue(phase), 150);
    const entered = deferredSdk(); const release = deferredSdk(); const write = d.setCapabilityValue.bind(d);
    d.setCapabilityValue = async (id, value) => {
      if (id === 'measure_power' && value === held) { entered.resolve(); await release.promise; }
      return write(id, value);
    };
    now = 104100;
    d.subscriptions[0](payload(-300, false, 10), '/app/device/property/' + sn);
    try {
      await entered.promise; await settle();
      if (held === null) assert.equal(d.available, false, 'outgoing relay still visible');
      else assert.equal(d.getCapabilityValue('measure_power'), null);
      now = 105000;
      [...d.timers.values()].find(x => x.interval).fn(); await settle();
      assert.equal(d.getCapabilityValue(phase), null);
      assert.equal(d.available, false, 'first periodic tick retires a pending swap');
      assert.throws(() => d.gridPowerAbove('import', 0));
    } finally { release.resolve(); await settle(); }
    assert.equal(d.available, true);
    assert.equal(d.getCapabilityValue('measure_power'), -300);
    assert.equal(d.getCapabilityValue(phase), -300);
  });
}

test('new Flow readings require applied direct CT1 and a current connection and leave counters untouched', async t => {
  let now=100000, current=true, seq=0;
  t.mock.method(Date,'now',()=>now);
  const d=paired421(async ()=>'1.0.0.52');
  d.getAvailable=()=>d.available;
  await d.onInit(); await settle();
  t.after(()=>d.onUninit());
  const send=async w=>{
    d.subscriptions.at(-1)(payload(w,false,++seq),'/app/device/property/'+sn,{
      receivedAt:now,receivedMonoMs:now,retained:false,duplicate:false,connectionEpoch:3,isCurrent:()=>current,
    });
    await settle();
  };
  assert.throws(()=>d.verifiedGridWatts());
  await send(3600);
  now+=1000;
  await send(-600);
  const checkpoint=structuredClone([...d.store]);
  const writes=d.writes.length;
  assert.equal(d.verifiedGridWatts(),-600);
  assert.equal(d.energyWatch.view(now,false).direct.value,-600);
  d.values.set('measure_power',100);
  assert.throws(()=>d.verifiedGridWatts());
  d.values.set('measure_power',-600);
  current=false;
  assert.throws(()=>d.verifiedGridWatts());
  assert.equal(d.energyWatch.view(now,false).direct,undefined);
  current=true; now+=5000;
  assert.throws(()=>d.verifiedGridWatts());
  assert.deepEqual([...d.store],checkpoint);
  assert.equal(d.writes.length,writes);
});

test('a short CT1 gap retains the withheld reason after direct recovery, without revealing the other meter',async t=>{
  const {d,step,checkpoint}=await renewalHarness(t,(_,host)=>host);
  d.getAvailable=()=>d.available;
  await step(1000,true);
  const saved=checkpoint();
  await step(5000,false,'OTHER_METER_PRIVATE');
  const gap=()=>d.getDualCtEnergyDiagnostics().lastPowerGap;
  assert.equal(d.getCapabilityValue('measure_power'),null);
  assert.deepEqual(gap(),{reason:'sample_invalid',ageSec:0});
  await step(1000,true);
  await step(1000,true);
  assert.equal(d.getDualCtEnergyDiagnostics().condition,'direct');
  assert.deepEqual(gap(),{reason:'sample_invalid',ageSec:2});
  assert.doesNotMatch(JSON.stringify(gap()),/PRIVATE/);
  assert.equal(checkpoint().exportedWh,saved.exportedWh);
  assert.equal(checkpoint().importedWh,saved.importedWh,'first returning direct packet anchors only');
});

test('diagnostics require the actual direct or relay tile value to match the committed receipt', async t => {
  const { d, step, checkpoint } = await renewalHarness(t, (_, host) => host);
  d.getAvailable = () => d.available;
  for (const direct of [true, false]) {
    await step(direct ? 1000 : 5000, direct);
    const read = () => d.getDualCtEnergyDiagnostics();
    const prior = d.values.get('measure_power');
    const writes = d.writes.length;
    const saved = checkpoint();
    assert.equal(read().condition, direct ? 'direct' : 'relay');
    d.values.set('measure_power', prior + 1);
    assert.equal(read().condition, 'unverified');
    assert.equal(read().publication.matchesTile, false);
    assert.equal(read().publication.source, direct ? 'direct' : 'relay');
    assert.equal(read().publication.receiptAgeMs, 0);
    d.values.set('measure_power', prior);
    assert.equal(read().condition, direct ? 'direct' : 'relay');
    assert.deepEqual(checkpoint(), saved);
    assert.equal(d.writes.length, writes);
  }
});

test('a recovered gap between support reads remains visible and reads never advance the ticker', async t => {
  const { d, step } = await renewalHarness(t, (_, host) => host);
  d.getAvailable = () => d.available;
  await step(1000, true);
  await step(5000, false, 'OTHER_METER_PRIVATE');
  await step(1000, false, 'OTHER_METER_PRIVATE');
  await step(1000, true);
  await step(1000, true);
  const read = () => d.getDualCtEnergyDiagnostics();
  const counts = read().powerCoverage;
  assert.equal(counts.interruptions, 1);
  assert.equal(counts.recoveries, 1);
  assert.equal(counts.direct + counts.relay + counts.no_watts + counts.unavailable + counts.unverified, 5);
  assert.ok(counts.unavailable + counts.no_watts >= 2);
  assert.deepEqual(read().powerCoverage, counts);
  assert.doesNotMatch(JSON.stringify(counts), /OTHER_METER|3600/);
});

for (const state of ['same host', 'detached', 'direct restored', 'host changed', 'unit replaced']) {
  test('Dual CT rechecks one burst after a held linked refresh with ' + state, async () => {
    const d = paired421(async () => '1.0.0.52');
    const held = deferredSdk();
    let wake, calls = 0, detached = 0, direct = false;
    let host = 'A';
    let unit = { onLinkedGridChange: fn => { wake = fn; return () => { detached++; }; } };
    d.linkedUnit = () => unit;
    d.linkedGrid.host = () => host;
    d.adapter = {
      hasFreshDirectProjection: () => direct, needsLinkedRefresh: () => true,
      refresh: async () => { if (++calls === 1) await held.promise; },
    };
    d.details.render = async () => {};
    d.watchLinkedGrid(host, d.generation);
    for (let i = 0; i < 100; i++) wake();
    assert.equal(calls, 1);
    if (state === 'detached') d.detachGridListener();
    if (state === 'direct restored') direct = true;
    if (state === 'host changed') host = 'B';
    if (state === 'unit replaced') unit = {};
    held.resolve();
    await settle();
    assert.equal(calls, state === 'same host' ? 2 : 1);
    if (!detached) d.detachGridListener();
    wake();
    await settle();
    assert.equal(calls, state === 'same host' ? 2 : 1);
    assert.equal(detached, 1);
  });
}

test('a retained packet on a replacement socket invalidates old direct watts immediately, never fills downtime', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const d = new Driver(); enabled(d);
  try {
    await d.onInit();
    const emit = async (connectionEpoch, retained = false, receivedMonoMs = now) => {
      d.subscriptions[0](payload(3600), `/app/device/property/${sn}`,
        { receivedAt:now, receivedMonoMs, retained, duplicate:false, connectionEpoch });
      await settle();
    };
    await emit(1); now += 1000; await emit(1);
    const first = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
    assert.equal(d.values.get('measure_power'), 3600);
    now += 1000; await emit(2, true);
    assert.equal(d.values.get('measure_power'), null);
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), first);
    now += 1000; await emit(2);
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), first);
    now += 1000; await emit(2);
    const after = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
    assert.equal(after.importedWh, first.importedWh + 1);
    now += 1000; await emit(2, false, now - 1000);
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), after);
    now += 1000; await emit(2);
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY), after);
  } finally { await d.onUninit(); }
});

test('an unadvanced monotonic clock must not add phantom import or export', async t => {
  let now;
  t.mock.method(Date, 'now', () => now);
  for (const watts of [3600, -3600]) {
    now = 1000;
    const d = new Driver(); enabled(d);
    try {
      await d.onInit();
      const emit = async () => {
        d.subscriptions[0](payload(watts), `/app/device/property/${sn}`,
          { receivedAt:now, receivedMonoMs:1000, retained:false, duplicate:false, connectionEpoch:1 });
        await settle();
      };
      await emit();
      const first = structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
      now += 1000; await emit();
      assert.equal(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY).importedWh, first.importedWh);
      assert.equal(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY).exportedWh, first.exportedWh);
    } finally { await d.onUninit(); }
  }
});

test('coverage measures the periods actually counted across subscription changes and gaps, including idle', async t => {
  let now = 1000;
  t.mock.method(Date,'now',()=>now);
  const d = new Driver(); enabled(d);
  try {
    await d.onInit();
    const emit = async (watts,epoch=1) => {
      d.subscriptions[0](payload(watts), `/app/device/property/${sn}`,
        { receivedAt:now,receivedMonoMs:now,retained:false,duplicate:false,connectionEpoch:epoch });
      await settle();
    };
    const read = () => d.getDualCtEnergyDiagnostics().intervalCoverage;
    assert.equal(read(),undefined);
    await emit(3600); now += 1000; await emit(3600);
    const first=read();
    assert.equal(first.coveredMs,1000);
    now += 5000; await emit(-3600);
    assert.equal(read().tailMs,5000);
    assert.equal(read().coveredMs,1000);
    now += 1000; await emit(-3600);
    now += 1000; await emit(-3600);
    now += 1000; await emit(0,2);
    now += 1000; await emit(0,2);
    now += 1000; await emit(0,2);
    assert.deepEqual(read(), { series:first.series, anchors:3,intervals:3,spanMs:11000,coveredMs:3000,uncoveredMs:8000,
      longestGapMs:6000,deliveryGaps:1,socketChanges:1,sequenceResets:0,clockBreaks:0,backpressure:0,tailMs:0 });
    const state = d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);
    assert.equal(state.importedWh,1); assert.equal(state.exportedWh,1);
  } finally { await d.onUninit(); }
});

// Equal 3.6 kW plateaux add 1 Wh per second. A two-second linear
// reversal has one triangle of 0.5 Wh in each direction.
test('synthetic CT1 on the .52 profile and the community three-phase path split reversals, ignore CT2 and resume without backfill',async t=>{
  let now;
  t.mock.method(Date,'now',()=>now);
  for(const three of [false,true]){
    now=100000;
    const d=three?new Driver():paired421(async ()=>'1.0.0.52');
    if(three)enabledCommunity(d);
    const initial=d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);
    const imp=initial?.importedWh??0,exp=initial?.exportedWh??0;
    try{
      await d.onInit();
      const feed=async(dt,net,extra={})=>{
        now+=dt;
        const phase=three ? [net+700,-1000,300] : [net,0,0];
        const entries=[[962,phase[0]],[963,phase[1]],[772,phase[2]],[515,net],
          [991,-2000],[992,100],[993,500],[998,-1400]];
        const bytes=nested(1,Buffer.concat([nested(1,Buffer.concat(entries.map(([f,v])=>scalar(f,v)))),
          int(8,254),int(9,21),int(14,++sequence)]));
        d.subscriptions[0](bytes,`/app/device/property/${sn}`,
          {receivedAt:now,receivedMonoMs:now,retained:false,duplicate:false,connectionEpoch:1,...extra});
        await settle();
      };
      const check=(i,e)=>{
        const c=d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);
        assert.deepEqual([c.importedWh,c.exportedWh],[imp+i,exp+e],three?'three phase':'single phase');
      };
      await feed(0,3600);await feed(1000,3600);check(1,0);
      await feed(2000,-3600);check(1.5,0.5);
      await feed(1000,-3600);check(1.5,1.5);
      await feed(1000,0);check(1.5,2);
      await feed(1000,0);check(1.5,2);
      assert.equal(d.values.get('measure_power'),0);
      await feed(5000,3600); check(1.5,2);
      await feed(1000,3600); check(1.5,2);
      await feed(1000,3600); check(2.5,2);
      await feed(500,-3600,{duplicate:true}); check(2.5,2);
      await feed(500,3600); check(3.5,2);
      assert.deepEqual([d.values.get('meter_power.imported'),d.values.get('meter_power.exported')],[Math.round(imp+3.5)/1000,Math.round(exp+2)/1000]);
      const c=d.getDualCtEnergyDiagnostics().intervalCoverage;
      if(three)assert.equal(c,undefined);
      else assert.deepEqual([c.coveredMs,c.uncoveredMs,c.deliveryGaps],[8000,6000,1]);
    }finally{await d.onUninit();}
  }
});

test('single-phase meter rejects a mixed phase frame without carrying CT2 or the previous direction forward',async t=>{
  let now=100000; t.mock.method(Date,'now',()=>now);
  const d=paired421(async ()=>'1.0.0.52');
  try{
    await d.onInit();
    const emit=async frame=>{now+=1000;d.subscriptions[0](frame,`/app/device/property/${sn}`);await settle();};
    await emit(payload(3600,false));await emit(payload(3600,false));
    const before=structuredClone(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY));
    const xy=nested(1,Buffer.concat([nested(1,Buffer.concat([[962,3600],[963,-3600],[772,0],[515,0],[991,3600]]
      .map(([f,v])=>scalar(f,v)))),int(8,254),int(9,21),int(14,++sequence)]));
    await emit(xy);
    assert.equal(d.getDualCtEnergyDiagnostics().feed.lastRejectionReason,'wiring_outside_qualification');
    await emit(payload(-3600,false));
    assert.deepEqual(d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY),before);
    await emit(payload(-3600,false));
    const after=d.store.get(DUAL_CT_ENERGY_CHECKPOINT_KEY);
    assert.deepEqual([after.importedWh,after.exportedWh],[before.importedWh,before.exportedWh+1]);
    assert.equal(d.getDualCtEnergyDiagnostics().intervalCoverage.uncoveredMs,2000);
  }finally{await d.onUninit();}
});
