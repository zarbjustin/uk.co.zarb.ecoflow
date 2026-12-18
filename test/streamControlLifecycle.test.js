'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { StreamControlFailure } = require('../.homeybuild/lib/streamControls');
const { PRICE_MAX_AGE_MS } = require('../.homeybuild/lib/automationSafety');

const MAIN = 'BK61CONTROLMAIN1';
const MEMBER = 'BK61CONTROLMEMBER';
const normal = { cmsMaxChgSoc: 80, cmsMinDsgSoc: 10, backupReverseSoc: 20, feedGridMode: 1,
  'energyStrategyOperateMode.operateSelfPoweredOpen': true };
class FakeDevice {
  log() {}
  constructor() {
    this.store = { mainSn: MAIN };
    this.values = {};
    this.capabilities = new Set(['charge_limit', 'discharge_limit', 'backup_reserve_soc', 'feed_in_control', 'operating_mode',
      'meter_power.charged', 'meter_power.discharged']);
    this.listeners = {};
    this.timers = new Map();
    this.nextTimer = 0;
    this.autoWait = true;
    this.warnings = [];
  }
  getData() { return { sn: MEMBER }; }
  getSetting() { return false; }
  getStoreValue(key) { return this.store[key]; }
  hasCapability(key) { return this.capabilities.has(key); }
  getCapabilityValue(key) { return this.values[key]; }
  async setCapabilityValue(key, value) { this.values[key] = value; }
  async addCapability(key) { this.capabilities.add(key); }
  async setCapabilityOptions() {}
  async setStoreValue(key, value) { this.store[key] = value; }
  async setWarning(message) { this.warnings.push(message); }
  registerCapabilityListener(key, callback) { this.listeners[key] = callback; }
  error(...args) { throw new Error(args.join(' ')); }
}

const originalLoad = Module._load;
let StreamDevice;
let StreamDriver;
try {
  Module._load = function load(request, ...args) {
    if (request === 'homey') return { Device: FakeDevice, Driver: class { log() {} } };
    return originalLoad.call(this, request, ...args);
  };
  StreamDevice = require('../.homeybuild/drivers/stream/device');
  StreamDriver = require('../.homeybuild/drivers/stream/driver');
} finally { Module._load = originalLoad; }

test('registered price condition cards use session freshness and propagate stale-price errors', async () => {
  const listeners = {};
  const driver = new StreamDriver();
  const card = (id) => ({ registerRunListener: (callback) => { listeners[id] = callback; } });
  driver.homey = { flow: { getConditionCard: card, getActionCard: card, getDeviceTriggerCard: card } };
  await driver.onInit();
  const h = await harness();
  h.device.values.tariff_price_now = -5;
  assert.throws(() => listeners.electricity_price({ device: h.device, direction: 'below', price: 10 }), /price/i);
  assert.throws(() => listeners.electricity_price_negative({ device: h.device }), /price/i);
  await h.device.flowSetElectricityPrice(-5);
  assert.equal(listeners.electricity_price({ device: h.device, direction: 'below', price: 10 }), true);
  assert.equal(listeners.electricity_price_negative({ device: h.device }), true);
  h.device.priceUpdatedAt = Date.now() - PRICE_MAX_AGE_MS - 1;
  assert.throws(() => listeners.electricity_price({ device: h.device, direction: 'above', price: 10 }), /price/i);
  assert.throws(() => listeners.electricity_price_negative({ device: h.device }), /price/i);
  await h.device.onTeardown();
});

test('registered solar conditions reject missing values and trial-suppressed installation readings', async () => {
  const listeners = {};
  const driver = new StreamDriver();
  const card = id => ({ registerRunListener: callback => { listeners[id] = callback; } });
  driver.homey = { flow: { getConditionCard: card, getActionCard: card, getDeviceTriggerCard: card } };
  await driver.onInit();
  const h = await harness();
  h.device.values['measure_power.pv'] = null;
  assert.throws(() => listeners.solar_power_below({ device: h.device, watts: 100 }), /readings/i);
  assert.throws(() => !listeners.solar_power_below({ device: h.device, watts: 100 }), /readings/i);
  h.device.values['measure_power.pv'] = 0;
  h.device.legacyFlowReadings.observe('measure_power.pv', 0, 0, Date.now());
  assert.equal(listeners.solar_power_below({ device: h.device, watts: 100 }), true);
  h.device.values['measure_power.pv'] = 500;
  h.device.legacyFlowReadings.observe('measure_power.pv', 500, 500, Date.now());
  assert.equal(listeners.solar_power_above({ device: h.device, watts: 100 }), true);
  h.device.monitoringEnabled = true;
  assert.throws(() => listeners.solar_power_above({ device: h.device, watts: 100 }), /conditions are unavailable/);
  assert.throws(() => listeners.solar_power_below({ device: h.device, watts: 1000 }), /conditions are unavailable/);
  await h.device.onTeardown();
});

test('registered battery conditions stop both normal and inverted Flows during unsafe trial transitions', async () => {
  const listeners = {};
  const driver = new StreamDriver();
  const card = id => ({ registerRunListener: callback => { listeners[id] = callback; } });
  driver.homey = { flow: { getConditionCard: card, getActionCard: card, getDeviceTriggerCard: card } };
  await driver.onInit();
  const h = await harness();
  h.device.values.measure_battery = 53;
  h.device.values.measure_power = -291;
  h.device.legacyFlowReadings.observe('measure_battery', 53, 53, Date.now());
  h.device.legacyFlowReadings.observe('measure_power', -291, -291, Date.now());
  assert.equal(listeners.is_charging({ device: h.device }), false);
  assert.equal(listeners.battery_soc({ device: h.device, direction: 'above', level: 50 }), true);
  const args = { device: h.device, direction: 'above', level: 50, watts: 100, mode: 'self_powered' };
  for (const guard of ['monitoringEnabled', 'monitoringRollbackPending', 'monitoringSettingsCount']) {
    h.device[guard] = guard === 'monitoringSettingsCount' ? 1 : true;
    for (const id of ['is_charging', 'battery_soc', 'is_exporting', 'solar_power_above',
      'solar_power_below', 'charging_from_solar', 'operating_mode_is', 'feed_in_enabled']) {
      assert.throws(() => listeners[id](args), /Monitoring reporter|conditions are unavailable/, `${guard}: ${id}`);
      assert.throws(() => !listeners[id](args), /Monitoring reporter|conditions are unavailable/, `inverted ${guard}: ${id}`);
    }
    h.device[guard] = guard === 'monitoringSettingsCount' ? 0 : false;
  }
  await h.device.onTeardown();
});

test('safety Flow metadata keeps installation filters and translated policy/freshness hints', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..', '.homeycompose', 'flow');
  for (const [type, id] of [
    ['actions', 'prepare_for_cheap_import'], ['actions', 'prepare_for_peak_export'],
    ['actions', 'release_for_export'], ['actions', 'set_electricity_price'],
    ['conditions', 'electricity_price'], ['conditions', 'electricity_price_negative'],
  ]) {
    const data = JSON.parse(fs.readFileSync(path.join(root, type, `${id}.json`), 'utf8'));
    assert.equal(data.args.find((arg) => arg.name === 'device').filter, 'driver_id=stream');
    for (const locale of ['en', 'de', 'nl']) assert.ok(data.hint[locale].length > 20);
    if (id.startsWith('electricity_price') || id === 'set_electricity_price') assert.match(data.hint.en, /90/);
  }
});

test('an old in-flight price action cannot reactivate conditions after re-init or a unit change', async () => {
  for (const change of ['reinit', 'unit']) {
    const h = await harness();
    let complete;
    let started;
    const entered = new Promise((resolve) => { started = resolve; });
    h.device.setCapabilityValue = async (key, value) => {
      if (key === 'tariff_price_now') {
        started();
        await new Promise((resolve) => { complete = resolve; });
      }
      h.device.values[key] = value;
    };
    const price = h.device.flowSetElectricityPrice(-5);
    await entered;
    if (change === 'reinit') {
      await h.device.onTeardown();
      await h.device.onReady();
    } else {
      h.device.getSetting = (key) => (key === 'price_unit' ? 'ct/kWh' : false);
      await h.device.onSettingsChanged({ price_unit: 'ct/kWh' }, ['price_unit']);
    }
    complete();
    await assert.rejects(price, /interrupted/);
    assert.throws(() => h.device.priceIsNegative(), /price/i);
    await h.device.onTeardown();
  }
});

async function harness() {
  const device = new StreamDevice();
  const reads = [];
  const writes = [];
  const state = { ...normal };
  device.homey = {
    settings: { get: (key) => ({ accessKey: 'test-access', secretKey: 'test-secret' }[key]) },
    setTimeout: (callback, ms) => {
      const timer = ++device.nextTimer;
      device.timers.set(timer, { callback, ms });
      if (ms === 1500 && device.autoWait) queueMicrotask(() => { device.timers.delete(timer); callback(); });
      return timer;
    },
    clearTimeout: (timer) => device.timers.delete(timer),
    flow: { getDeviceTriggerCard: () => ({ trigger: async () => {} }) },
  };
  device.clientCredentialsKey = 'test-access:test-secret:';
  device.client = {
    getMainSn: async () => MAIN,
    getQuotaAll: async (sn, options) => { reads.push({ sn, options }); return { ...state }; },
    setQuota: async (payload) => {
      writes.push(payload);
      const params = payload.params;
      if (params.cfgMaxChgSoc !== undefined) state.cmsMaxChgSoc = params.cfgMaxChgSoc;
      if (params.cfgMinDsgSoc !== undefined) state.cmsMinDsgSoc = params.cfgMinDsgSoc;
      if (params.cfgBackupReverseSoc !== undefined) state.backupReverseSoc = params.cfgBackupReverseSoc;
      if (params.cfgFeedGridMode !== undefined) state.feedGridMode = params.cfgFeedGridMode;
      if (params.cfgEnergyStrategyOperateMode) {
        for (const key of Object.keys(state).filter((value) => value.startsWith('energyStrategyOperateMode.'))) delete state[key];
        for (const [key, value] of Object.entries(params.cfgEnergyStrategyOperateMode)) state[`energyStrategyOperateMode.${key}`] = value;
      }
    },
  };
  await device.onReady();
  await device.beforeFirstPoll();
  return { device, reads, writes, state };
}

test('new STREAM mode actions expose only supported writes while saved cards and reported modes keep all IDs', () => {
  const { flow } = require('../app.json');
  const actions = flow.actions.filter(c => c.args?.some(a => a.name === 'mode' && a.type === 'dropdown'));
  const legacy = actions.find(c => c.id === 'set_operating_mode');
  const current = actions.find(c => c.id === 'set_stream_operating_mode');
  assert.deepEqual(actions.filter(c => !c.deprecated).map(c => c.id), ['set_stream_operating_mode']);
  assert.equal(legacy.deprecated, true);
  assert.deepEqual(current.args[0], legacy.args[0]);
  assert.equal(current.args[0].filter, 'driver_id=stream');
  assert.equal(current.advanced, undefined);
  assert.equal(current.tokens, undefined);
  const modes = card => card.args.find(arg => arg.name === 'mode').values.map(v => v.id);
  assert.deepEqual(modes(current), ['self_powered', 'ai']);
  assert.deepEqual(modes(legacy), ['self_powered', 'ai', 'scheduled', 'tou']);
  assert.deepEqual(modes(flow.conditions.find(c => c.id === 'operating_mode_is')), modes(legacy));
  assert.ok(flow.triggers.some(c => c.id === 'operating_mode_changed' && !c.deprecated));
  for (const lang of ['en', 'de', 'nl']) {
    assert.match(current.hint[lang], /EcoFlow/);
    assert.match(current.titleFormatted[lang], /\[\[mode\]\]/);
    for (const value of legacy.args[1].values.slice(2)) assert.match(value.title[lang], /EcoFlow/);
  }
});

test('saved and replacement mode actions share guarded main readback and reject unsupported inputs before any API call', async t => {
  const actions = {};
  const driver = new StreamDriver();
  const ignore = () => ({ registerRunListener() {} });
  driver.homey = { flow: { getConditionCard: ignore, getDeviceTriggerCard: ignore,
    getActionCard: id => ({ registerRunListener: callback => { actions[id] = callback; } }) } };
  await driver.onInit();
  for (const id of ['set_operating_mode', 'set_stream_operating_mode']) {
    const { device, writes, reads } = await harness();
    t.after(() => device.onTeardown());
    const run = mode => actions[id]({ device, mode });
    const resolveMain = t.mock.method(device.client, 'getMainSn');
    for (const mode of ['scheduled', 'tou']) await assert.rejects(run(mode), /EcoFlow app/);
    for (const mode of [undefined, 'unknown', { id: 'ai' }]) await assert.rejects(run(mode), /Unsupported/);
    assert.equal(resolveMain.mock.callCount(), 0);
    assert.equal(reads.length, 0);
    assert.equal(writes.length, 0);
    for (const mode of ['ai', 'self_powered']) {
      await run(mode);
      assert.equal(device.values.operating_mode, mode);
      assert.equal(writes.at(-1).sn, MAIN);
      assert.equal(reads.at(-1).options.fresh, true);
    }
    device.monitoringEnabled = true;
    await assert.rejects(run('ai'));
    assert.equal(writes.length, 2);
  }
});

test('all BK Flow controls and capability listeners use fresh main-target readback and normalized values', async () => {
  const h = await harness();
  for (const mode of ['scheduled', 'tou']) {
    await assert.rejects(h.device.flowSetOperatingMode(mode), /EcoFlow app/);
    assert.equal(h.writes.length, 0);
  }
  await h.device.flowSetOperatingMode('ai');
  await h.device.flowSetFeedIn(true);
  await h.device.flowSetChargeLimit(120);
  await h.device.flowSetDischargeLimit(15);
  await h.device.flowSetBackupReserve(80);
  await h.device.listeners.charge_limit(85);
  await h.device.listeners.feed_in_control(false);
  assert.equal(h.device.values.operating_mode, 'ai');
  assert.equal(h.device.values.charge_limit, 85);
  assert.equal(h.device.values.feed_in_control, false);
  assert.ok(h.writes.every((payload) => payload.sn === MAIN));
  assert.ok(h.reads.every(({ sn, options }) => sn === MAIN && options.fresh === true));
  assert.equal(h.device.getEnergyDiagnostics().samples, 0, 'control snapshots never enter battery accounting');
  await h.device.onTeardown();
});

test('cached requested values cannot mask an accepted-but-unapplied write or a failed fresh read', async () => {
  const h = await harness();
  h.device.values.charge_limit = 100;
  h.device.client.setQuota = async (payload) => { h.writes.push(payload); };
  await assert.rejects(h.device.flowSetChargeLimit(100), StreamControlFailure);
  assert.equal(h.device.values.charge_limit, 80);
  assert.equal(h.reads.length, 4);
  assert.equal(h.writes.length, 1);
  assert.match(h.device.warnings.at(-1), /1 accepted, 0 read back/);
  assert.ok(!h.device.warnings.at(-1).includes(MAIN));
  h.device.client.getQuotaAll = async () => { throw new Error(`timeout ${MAIN} secret`); };
  await assert.rejects(h.device.flowSetChargeLimit(100), /no commands sent/);
  assert.equal(h.writes.length, 1);
  assert.ok(!h.device.warnings.at(-1).includes('secret'));
  await h.device.onTeardown();
});

test('cheap/peak helpers serialize full sequences and retain reported state after partial failure', async () => {
  const h = await harness();
  const write = h.device.client.setQuota;
  h.device.client.setQuota = async (payload) => {
    if (payload.params.cfgBackupReverseSoc !== undefined) {
      h.writes.push(payload);
      throw new Error('API rejected reserve');
    }
    return write(payload);
  };
  await assert.rejects(h.device.flowPrepareCheapImport(90), /incomplete/);
  assert.equal(h.device.values.charge_limit, 100);
  assert.equal(h.device.values.backup_reserve_soc, 20);
  assert.equal(h.writes.length, 2);
  assert.match(h.device.warnings.at(-1), /charge_limit=80/);
  h.device.client.setQuota = write;
  await h.device.flowReleaseForExport();
  assert.deepEqual(h.writes.slice(2).map((payload) => payload.params),
    [{ cfgMinDsgSoc: 0 }, { cfgBackupReverseSoc: 3 }, { cfgFeedGridMode: 2 }]);
  assert.equal(h.device.values.backup_reserve_soc, 3);
  assert.equal(h.device.values.discharge_limit, 0);
  assert.equal(h.device.warnings.at(-1), null, 'only the previous control warning is cleared');
  await h.device.onTeardown();
});

test('shutdown cancels a readback wait, clears timers and prevents another command or poll', async () => {
  const h = await harness();
  h.device.autoWait = false;
  const action = h.device.flowPrepareCheapImport(90);
  const outcome = assert.rejects(action, StreamControlFailure);
  for (let i = 0; i < 100 && !h.device.controlWaits.size; i += 1) await Promise.resolve();
  assert.equal(h.device.controlWaits.size, 1);
  await h.device.onUninit();
  await outcome;
  assert.equal(h.device.controlWaits.size, 0);
  assert.equal(h.device.timers.size, 0);
  assert.equal(h.writes.length, 1);
  assert.equal(h.reads.length, 1);
  assert.equal(h.device.warnings.length, 0, 'no SDK warning calls after teardown');
});

test('shutdown during an in-flight command cannot trigger readback or optimistic updates when it settles', async () => {
  const h = await harness();
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  h.device.client.setQuota = async (payload) => {
    h.writes.push(payload);
    entered();
    await new Promise((resolve) => { release = resolve; });
  };
  const action = h.device.flowPrepareCheapImport(90);
  const outcome = assert.rejects(action, StreamControlFailure);
  await started;
  await h.device.onUninit();
  // Re-init of the same object must not reactivate a previous session's command.
  await h.device.onReady();
  release();
  await outcome;
  assert.equal(h.reads.length, 1);
  assert.equal(h.writes.length, 1);
  assert.equal(h.device.values.charge_limit, 80);
  assert.equal(h.device.warnings.length, 0);
});

test('price conditions fail closed after expiry/restart and reject invalid updates', async (t) => {
  let now = 10000000;
  t.mock.method(Date, 'now', () => now);
  const h = await harness();
  h.device.values.tariff_price_now = -5;
  assert.throws(() => h.device.priceIsNegative(), /price missing/, 'a restored tile has no current-session timestamp');
  await h.device.flowSetElectricityPrice(-5);
  assert.equal(h.device.priceIsNegative(), true);
  assert.equal(h.device.priceIs('below', 0), true);
  assert.equal(h.device.priceIs('above', -10), true);
  now += PRICE_MAX_AGE_MS + 1;
  assert.throws(() => h.device.priceIsNegative(), /older than 90 minutes/);
  assert.throws(() => h.device.priceIs('below', 0), /older than 90 minutes/);
  await assert.rejects(h.device.flowSetElectricityPrice(Infinity), /finite/);
  assert.equal(h.device.values.tariff_price_now, -5);
  assert.throws(() => h.device.priceIsNegative(), /older than 90 minutes/);
  await h.device.flowSetElectricityPrice(0);
  assert.equal(h.device.priceIs('below', 10), true);
  assert.throws(() => h.device.priceIs('below', NaN), /finite threshold/);
  await h.device.onSettingsChanged({}, ['price_unit']);
  assert.throws(() => h.device.priceIsNegative(), /price missing/);
  await h.device.onTeardown();
});

test('relinked main is used for controls and a later membership change prevents any write', async () => {
 const h=await harness();const next='BK61RELINKMAIN01';
 h.device.client.getMainSn=async()=>next;await h.device.beforeFirstPoll();
 await h.device.flowSetFeedIn(true);
 assert.ok(h.writes.length>0);assert.ok(h.writes.every(w=>w.sn===next));assert.ok(h.reads.every(r=>r.sn===next));
 h.writes.length=0;h.device.client.getMainSn=async()=>MAIN;
 await assert.rejects(h.device.flowSetFeedIn(false),/unverified/);assert.equal(h.writes.length,0);
 await h.device.onTeardown();
});

test('main change between command preflight and first write fails closed', async () => {
 const h=await harness();let calls=0;
 h.device.client.getMainSn=async()=> ++calls<3?MAIN:'BK61RELINKMAIN01';
 await assert.rejects(h.device.flowSetFeedIn(true));assert.equal(h.writes.length,0);await h.device.onTeardown();
});
