'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const originalLoad = Module._load;
let EcoFlowApp;
try {
  Module._load = function load(request, ...args) {
    if (request === 'homey') return { App: class {} };
    return originalLoad.call(this, request, ...args);
  };
  EcoFlowApp = require('../.homeybuild/app');
} finally { Module._load = originalLoad; }

function harness() {
  const app = new EcoFlowApp();
  const settings = new EventEmitter();
  settings.get = () => null;
  const timers = new Map();
  let nextTimer = 0;
  app.homey = {
    settings,
    setTimeout: (fn) => { timers.set(++nextTimer, fn); return nextTimer; },
    clearTimeout: (id) => timers.delete(id),
  };
  app.log = () => {};
  app.error = () => {};
  return { app, settings, timers };
}

test('cancelled research cannot attach after slow app/Developer connections finish', async () => {
  for (const transport of ['app', 'developer']) {
    const { app } = harness(); await app.onInit();
    let release; let attached = 0; let active = true;
    const waiting = new Promise((resolve) => { release = resolve; });
    const mqtt = { subscribe() { attached++; }, unsubscribe() {}, hasSubscribers: false, end: async () => {} };
    if (transport === 'app') { app.appMqtt = mqtt; app.getAppMqtt = async () => waiting; }
    else { app.mqtt = mqtt; app.getMqtt = async () => waiting; }
    const pending = transport === 'app' ? app.subscribeAppRealtime('ZZ99SYNTHETIC0001', () => {}, () => active)
      : app.subscribeRealtime('ZZ99SYNTHETIC0001', () => {}, undefined, () => active);
    active = false;
    if (transport === 'app') app.unsubscribeAppRealtime('ZZ99SYNTHETIC0001', () => {});
    else app.unsubscribeResearchRealtime('ZZ99SYNTHETIC0001', () => {});
    release(mqtt); assert.equal(await pending, false); assert.equal(attached, 0);
    await app.onUninit();
  }
});

test('a connection replaced while awaiting readiness cannot receive a stale subscription', async () => {
  for (const transport of ['app', 'developer']) {
    const { app } = harness(); await app.onInit(); let release; let attaches = 0;
    const old = { subscribe() { attaches++; }, hasSubscribers: false, end: async () => {} };
    const replacement = { hasSubscribers: true, end: async () => assert.fail('replacement closed') };
    const waiting = new Promise((resolve) => { release = resolve; });
    if (transport === 'app') { app.appMqtt = old; app.getAppMqtt = async () => waiting; }
    else { app.mqtt = old; app.getMqtt = async () => waiting; }
    const pending = transport === 'app' ? app.subscribeAppRealtime('BK21SYNTHETIC0001', () => {})
      : app.subscribeRealtime('BK21SYNTHETIC0001', () => {});
    if (transport === 'app') app.appMqtt = replacement;
    else app.mqtt = replacement;
    release(old); assert.equal(await pending, false); assert.equal(attaches, 0);
    replacement.end = async () => {}; await app.onUninit();
  }
});

test('stopping discovery preserves another pending app subscriber and its later readings', async () => {
  const { EcoFlowAppMqtt } = require('../.homeybuild/lib/EcoFlowAppMqtt');
  const { app } = harness(); await app.onInit();
  const mqtt = new EcoFlowAppMqtt({ client: {} }); let ends = 0; let readings = 0;
  mqtt.end = async () => { ends++; };
  app.appMqtt = mqtt; let release;
  app.getAppMqtt = async () => new Promise((resolve) => { release = resolve; });
  const regular = () => { readings++; }; const research = () => {};
  const pending = app.subscribeAppRealtime('BK21SYNTHETIC0001', regular);
  app.unsubscribeAppRealtime('ZZ99SYNTHETIC0001', research);
  assert.equal(ends, 0);
  release(mqtt); assert.equal(await pending, true);
  mqtt.onMessage('/app/device/property/BK21SYNTHETIC0001', Buffer.from('{}'));
  assert.equal(readings, 1); assert.equal(ends, 0);
  app.unsubscribeAppRealtime('BK21SYNTHETIC0001', regular); assert.equal(ends, 1);
  await app.onUninit();
});

test('discovery unsubscribes only its callbacks on a shared meter identity in both transports', async () => {
  const { EcoFlowMqtt } = require('../.homeybuild/lib/EcoFlowMqtt');
  const { EcoFlowAppMqtt } = require('../.homeybuild/lib/EcoFlowAppMqtt');
  const { app } = harness(); await app.onInit(); const sn = 'BK21SYNTHETIC0001';
  const mqtt = new EcoFlowMqtt({ accessKey: 'synthetic', secretKey: 'synthetic' });
  const appMqtt = new EcoFlowAppMqtt({ client: {} }); let ends = 0;
  mqtt.end = appMqtt.end = async () => { ends++; };
  app.mqtt = mqtt; app.appMqtt = appMqtt;
  app.getMqtt = async () => mqtt; app.getAppMqtt = async () => appMqtt;
  let regularQuota = 0; let regularFrames = 0; let researchSamples = 0;
  const regular = () => { regularQuota++; }; const regularFrame = () => { regularFrames++; };
  const research = () => { researchSamples++; }; const researchFrame = () => { researchSamples++; };
  await app.subscribeRealtime(sn, regular); await app.subscribeRealtime(sn, research);
  await app.subscribeAppRealtime(sn, regularFrame); await app.subscribeAppRealtime(sn, researchFrame);
  app.unsubscribeResearchRealtime(sn, research); app.unsubscribeAppRealtime(sn, researchFrame);
  mqtt.onMessage(`/open/synthetic/${sn}/quota`, Buffer.from('{"power":5}'));
  appMqtt.onMessage(`/app/device/property/${sn}`, Buffer.from('{}'));
  assert.equal(regularQuota, 1); assert.equal(regularFrames, 1); assert.equal(researchSamples, 0);
  assert.equal(ends, 0); assert.equal(mqtt.hasSubscribers, true);
  await app.onUninit();
});

test('idle research Developer connection is released only after another pending subscription settles', async () => {
  const { EcoFlowMqtt } = require('../.homeybuild/lib/EcoFlowMqtt');
  const { app } = harness(); await app.onInit();
  const mqtt = new EcoFlowMqtt({ accessKey: 'synthetic', secretKey: 'synthetic' }); let ends = 0;
  mqtt.end = async () => { ends++; }; app.mqtt = mqtt; let release;
  app.getMqtt = async () => new Promise((resolve) => { release = resolve; });
  const regular = () => {};
  const pending = app.subscribeRealtime('BK21SYNTHETIC0001', regular);
  app.unsubscribeResearchRealtime('ZZ99SYNTHETIC0001', () => {}); assert.equal(ends, 0);
  release(mqtt); assert.equal(await pending, true); assert.equal(ends, 0);
  app.unsubscribeRealtime('BK21SYNTHETIC0001', regular);
  app.unsubscribeResearchRealtime('ZZ99SYNTHETIC0001', () => {}); assert.equal(ends, 1);
  await app.onUninit();
});

test('5000 read-only conditions route to fresh device observations, not a control method', async () => {
  const { app } = harness();
  const listeners = new Map();
  app.homey.flow = { getConditionCard: (id) => ({ registerRunListener: (fn) => listeners.set(id, fn) }) };
  await app.onInit();
  assert.deepEqual([...listeners.keys()], ['smartmeter_grid_power_above', 'stream_5000_mode_is', 'stream_5000_reserve_enabled',
    'stream_5000_feed_in_limit_enabled', 'stream_5000_reserve_at_least', 'stream_5000_reading_current',
    'stream_5000_system_source', 'stream_5000_system_activity', 'stream_5000_system_soc',
    'coordination_readings_current', 'coordination_external_priority', 'coordination_grid_export_sustained', 'coordination_circuit_power_sustained',
    'smartmeter_grid_power_at_most', 'stream_unit_level', 'stream_unit_activity',
    'meter_ct2_current', 'meter_headroom_at_least', 'solar_generation_power', 'solar_surplus_at_most', 'battery_at_limit', 'battery_temperature',
    'meter_direct_current', 'meter_circuit_power', 'solar_generation_current', 'solar_observed_above', 'solar_surplus_above', 'battery_energy_available', 'battery_covers_demand', 'tariff_margin_positive', 'battery_plan_shortfall', 'stream_5000_preview_at_least', 'stream_5000_simulation_check', 'stream_5000_power_difference']);
  const device = {
    systemFeedInLimitEnabled: async () => false,
    systemReserveAtLeast: async percent => percent === 0,
    configurationModeIs: async (mode) => mode === 'custom',
    configurationReserveEnabled: async () => { throw new Error('Fresh state unavailable'); },
    monitoringReadingCurrent: async (field, role) => field === 'soc' && role === 'unit',
  };
  assert.equal(await listeners.get('stream_5000_feed_in_limit_enabled')({ device }), false);
  assert.equal(await listeners.get('stream_5000_reserve_at_least')({ device, percent: 0 }), true);
  assert.equal(await listeners.get('stream_5000_mode_is')({ device, mode: 'custom' }), true);
  await assert.rejects(listeners.get('stream_5000_reserve_enabled')({ device }), /Fresh state unavailable/);
  assert.equal(await listeners.get('stream_5000_reading_current')({ device, field: 'soc', role: 'unit' }), true);
  assert.equal(await listeners.get('stream_5000_reading_current')({ device, field: 'soc', role: 'system' }), false);
  await app.onUninit();
});

test('sustained CT1 trigger rejects changed rules and unqualified late Flow evaluation', async () => {
  const { app } = harness(); const listeners = new Map();
  app.homey.flow = {
    getConditionCard: () => ({ registerRunListener() {} }),
    getDeviceTriggerCard: id => ({ registerRunListener: fn => listeners.set(id, fn) }),
  };
  await app.onInit();
  const { gridNotificationKey } = require('../.homeybuild/lib/sustainedGridNotifications');
  const args = { direction: 'export', watts: 500, seconds: 60, hysteresis: 100, cooldown: 600,
    device: { gridNotificationEventCurrent: () => true } };
  const state = { ruleKey: gridNotificationKey(args), observation: {} };
  const run = listeners.get('smartmeter_grid_power_sustained');
  assert.equal(run(args, state), true);
  args.device.gridNotificationEventCurrent = () => false;
  assert.equal(run(args, state), false);
  assert.equal(run({ ...args, seconds: 120 }, state), false);
  const below = listeners.get('smartmeter_dual_ct_power_below_sustained');
  const channelArgs = { ...args, channel: 'ct2', device: { belowNotificationEventCurrent: channel => channel === 'ct2' } };
  assert.equal(below(channelArgs, { ...state, channel: 'ct2' }), true);
  assert.equal(below(channelArgs, { ...state, channel: 'ct1' }), false);
  await app.onUninit();
});

test('Flow observation routes never start on init, reject unavailable/inverted checks and cancel stale setup revisions', async () => {
  const { app, settings, timers } = harness(); const listeners = new Map();
  app.homey.__ = () => 'Current coordination readings unavailable';
  app.homey.flow = { getConditionCard: id => ({ registerRunListener: fn => listeners.set(id, fn) }),
    getTriggerCard: () => ({ trigger: async () => assert.fail('no active observation') }) };
  await app.onInit(); assert.equal(app.coordinationFlowMonitor, null);
  const initial = app.requestCoordinationFlowMonitor({ action: 'status' });
  assert.equal(initial.active, false); assert.equal(initial.revision, 0); assert.equal(timers.size, 0);
  for (const id of ['coordination_readings_current', 'coordination_external_priority', 'coordination_grid_export_sustained', 'coordination_circuit_power_sustained']) {
    await assert.rejects(listeners.get(id)({}), /unavailable/);
  }
  app.requestCoordinationFlowMonitor({ action: 'stop' });
  assert.throws(() => app.requestCoordinationFlowMonitor({ action: 'start', expectedRevision: initial.revision }), /setup_changed/);
  let stops = 0; app.coordinationFlowMonitor = { stop() { stops++; }, shutdown() { stops++; }, status() { return { active: false }; } };
  for (const key of ['streamCoordinationBindingsV1', 'appAuthPassword', 'accessKey']) settings.emit('set', key);
  assert.equal(stops, 3); assert.equal(app.requestCoordinationFlowMonitor({ action: 'status' }).revision, 4);
  await app.onUninit(); assert.equal(stops, 4);
  assert.throws(() => app.requestCoordinationFlowMonitor({ action: 'start', expectedRevision: 5 }), /stopped/);
});

test('app teardown detaches settings listeners and cancels pending reconnect callbacks', async () => {
  const { app, settings, timers } = harness();
  await app.onInit();
  settings.emit('set', 'accessKey');
  settings.emit('unset', 'appAuthPassword');
  assert.equal(timers.size, 2);
  await app.onUninit();
  assert.equal(settings.listenerCount('set'), 0);
  assert.equal(settings.listenerCount('unset'), 0);
  assert.equal(timers.size, 0);
  settings.emit('set', 'accessKey');
  assert.equal(timers.size, 0);
  assert.equal(await app.subscribeRealtime('BK61TEST00000001', () => {}), false);
  assert.equal(await app.subscribeAppRealtime('ES22TEST00000001', () => {}), false);
});

test('account changes revoke a pending page reader without enabling or altering any device or Flow', async () => {
  const { CoordinationWorkspace } = require('../.homeybuild/lib/coordinationWorkspace');
  const { app, settings } = harness(); await app.onInit();
  let signal;
  app.coordinationWorkspace = new CoordinationWorkspace(abort => { signal = abort; return new Promise(() => {}); });
  const pending = app.coordinationWorkspace.request({ action: 'open', consent: true, clientId: 'synthetic-page' });
  settings.emit('set', 'appAuthPassword');
  assert.equal((await pending).reason, 'session_expired'); assert.equal(signal.aborted, true);
  assert.equal(app.coordinationFlowMonitor, null); await app.onUninit();
});

test('original, ES21/ES22 and Dual CT transport subscribers coexist while research repeatedly detaches', async () => {
  const { EcoFlowMqtt } = require('../.homeybuild/lib/EcoFlowMqtt');
  const { EcoFlowAppMqtt } = require('../.homeybuild/lib/EcoFlowAppMqtt');
  const { app } = harness(); await app.onInit();
  const mqtt = new EcoFlowMqtt({ accessKey: 'synthetic', secretKey: 'synthetic' });
  const appMqtt = new EcoFlowAppMqtt({ client: {} }); let ends = 0;
  mqtt.end = appMqtt.end = async () => { ends++; };
  app.mqtt = mqtt; app.appMqtt = appMqtt; app.getMqtt = async () => mqtt; app.getAppMqtt = async () => appMqtt;
  const counts = new Map(); const owned = [];
  const originalSn = 'BK61SYNTHETIC0001';
  const original = () => counts.set('original', (counts.get('original') || 0) + 1);
  await app.subscribeRealtime(originalSn, original);
  for (const sn of ['ES21SYNTHETIC001', 'ES22SYNTHETIC001', 'ZZ42SYNTHETIC001']) {
    const fn = () => counts.set(sn, (counts.get(sn) || 0) + 1); owned.push([sn, fn]);
    await app.subscribeAppRealtime(sn, fn);
  }
  for (let cycle = 0; cycle < 50; cycle++) {
    for (const [sn] of owned) {
      const research = () => {};
      await app.subscribeAppRealtime(sn, research); app.unsubscribeAppRealtime(sn, research);
      appMqtt.onMessage(`/app/device/property/${sn}`, Buffer.from('{}'));
    }
    mqtt.onMessage(`/open/synthetic/${originalSn}/quota`, Buffer.from('{"power":0}'));
  }
  assert.equal(counts.get('original'), 50); for (const [sn] of owned) assert.equal(counts.get(sn), 50);
  assert.equal(ends, 0, 'research detach never closes another device connection');
  app.unsubscribeRealtime(originalSn, original); for (const [sn, fn] of owned) app.unsubscribeAppRealtime(sn, fn);
  await app.onUninit(); assert.equal(app.homey.settings.listenerCount('set'), 0);
});

test('late MQTT connection completion after app shutdown cannot attach a subscription', async () => {
  const { app } = harness();
  await app.onInit();
  let release;
  let entered;
  const connected = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  let attaches = 0;
  app.getMqtt = async () => { entered(); return connected; };
  const subscription = app.subscribeRealtime('BK61TEST00000001', () => {});
  await started;
  await app.onUninit();
  release({ subscribe() { attaches += 1; } });
  assert.equal(await subscription, false);
  assert.equal(attaches, 0);
});

test('late app-auth connection completion after shutdown cannot attach a subscription', async () => {
  const { app } = harness();
  await app.onInit();
  let release;
  let entered;
  const connected = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  let attaches = 0;
  app.getAppMqtt = async () => { entered(); return connected; };
  const subscription = app.subscribeAppRealtime('ES22TEST00000001', () => {});
  await started;
  await app.onUninit();
  release({ subscribe() { attaches += 1; } });
  assert.equal(await subscription, false);
  assert.equal(attaches, 0);
});

test('anonymous discovery is cleared immediately on account changes and shutdown, including late replies', async () => {
  const { app, settings } = harness();
  await app.onInit();
  const devices = [{ sn: 'ZZ11PRIVATE0001', productName: 'STREAM Expansion Battery 5000', name: 'PRIVATE', online: 1 }];
  app.beginStreamDiscoveryObservation()(devices);
  assert.equal(app.getStreamDiscoveryEvidence().groups[0].productHint, 'expansion_5000');
  const oldAccount = app.beginStreamDiscoveryObservation();
  settings.emit('set', 'appAuthPassword');
  assert.equal(app.getStreamDiscoveryEvidence(), null);
  oldAccount(devices);
  assert.equal(app.getStreamDiscoveryEvidence(), null);
  app.beginStreamDiscoveryObservation()(devices);
  const late = app.beginStreamDiscoveryObservation();
  await app.onUninit();
  late(devices);
  app.beginStreamDiscoveryObservation()(devices);
  assert.equal(app.getStreamDiscoveryEvidence(), null);
});

test('Dual CT research is never started automatically and is cleared on account unset and teardown', async () => {
  const { app, settings } = harness();
  await app.onInit();
  assert.equal(app.getDualCtResearchSnapshot().status, 'not_started');
  const calls = [];
  app.dualCtResearch = { stop: (...args) => calls.push(args), snapshot: () => ({ status: 'stopped' }) };
  settings.emit('unset', 'appAuthPassword');
  assert.deepEqual(calls[0], ['account_changed', true]);
  await app.onUninit();
  assert.deepEqual(calls[1], ['stopped', true]);
  assert.deepEqual(await app.startDualCtResearch(), { status: 'stopped' });
});

test('restarted Dual CT capture owns its inventory independently of a late stopped-account list', async () => {
  const pairing = require('../.homeybuild/lib/appAuthPairing');
  const original = pairing.appAuthClientFromSettings;
  const { app } = harness(); await app.onInit();
  let release; let lists = 0; const attached = [];
  const oldSn = 'ZZ98SYNTHETIC0001'; const newSn = 'ZZ99SYNTHETIC0001';
  const device = (sn) => ({ sn, productName: 'Smart Meter Dual CT', shared: false });
  pairing.appAuthClientFromSettings = () => ({ getDeviceList: async () => {
    lists++;
    if (lists === 1) return new Promise((resolve) => { release = resolve; });
    return [device(newSn)];
  } });
  app.subscribeAppRealtime = async (sn) => { attached.push(sn); return true; };
  app.unsubscribeAppRealtime = () => {};
  try {
    const oldCapture = app.startDualCtResearch();
    app.stopDualCtResearch();
    await app.startDualCtResearch();
    release([device(oldSn)]); await oldCapture;
    assert.deepEqual(attached, [newSn]);
    assert.equal(app.getDualCtResearchSnapshot().status, 'listening');
    assert.equal(app.getDualCtResearchSnapshot().deviceCount, 1);
  } finally { pairing.appAuthClientFromSettings = original; await app.onUninit(); }
});

test('active Dual CT Start keeps its original consent and reports both requested and effective modes', async () => {
  const pairing = require('../.homeybuild/lib/appAuthPairing');
  const original = pairing.appAuthClientFromSettings;
  try {
    for (const enabled of [false, true]) {
      const { app } = harness(); await app.onInit(); let lists = 0; let subscriptions = 0;
      pairing.appAuthClientFromSettings = () => ({ getDeviceList: async () => {
        lists++; return [{ sn: 'ZZ99SYNTHETIC0001', productName: '421',
          modelCodes: [{ field: 'productType', code: 421 }], shared: false }];
      } });
      app.subscribeAppRealtime = async () => { subscriptions++; return true; };
      app.unsubscribeAppRealtime = () => {};
      const first = await app.startDualCtResearch(enabled);
      assert.equal(first.captureStart.reused, false);
      assert.equal(first.captureStart.effectivePreviewEnabled, enabled);
      const view = app.getDualCtResearchView();
      assert.match(view.captureId, /^[0-9a-f-]{36}$/);
      assert.equal(view.preview.captureId, view.captureId);
      assert.equal(view.preview.enabled, enabled);
      const { dualCtResearchSnapshot } = require('../.homeybuild/lib/dualCtResearch');
      const { compact } = require('../settings/dual-ct-status');
      const accidentalEnvelope = { ...view.research, captureId: view.captureId,
        preview: { devices: [{ value: 1234567, sn: 'PRIVATE' }] } };
      for (const exported of [dualCtResearchSnapshot(accidentalEnvelope), compact(accidentalEnvelope)]) {
        assert.doesNotMatch(JSON.stringify(exported), /captureId|1234567|PRIVATE|candidateUnit/);
      }
      const again = await app.startDualCtResearch(!enabled);
      assert.equal(again.captureStart.reused, true);
      assert.equal(again.captureStart.requestedPreviewEnabled, !enabled);
      assert.equal(again.captureStart.effectivePreviewEnabled, enabled);
      assert.equal(again.captureStart.requiresRestart, true);
      assert.equal(app.getDualCtResearchView().captureId, view.captureId);
      assert.equal(lists, 1); assert.equal(subscriptions, 1);
      assert.doesNotMatch(JSON.stringify(app.getDualCtResearchSnapshot()), /captureId|candidateUnit|SYNTHETIC/);
      app.stopDualCtResearch();
      const restarted = await app.startDualCtResearch(!enabled);
      assert.equal(restarted.captureStart.effectivePreviewEnabled, !enabled);
      assert.equal(restarted.captureStart.requiresRestart, false);
      assert.notEqual(app.getDualCtResearchView().captureId, view.captureId);
      await app.onUninit();
    }
  } finally { pairing.appAuthClientFromSettings = original; }
});

test('Dual CT counter consent cannot be enabled or disabled by reusing a running capture', async () => {
  const pairing = require('../.homeybuild/lib/appAuthPairing');
  const original = pairing.appAuthClientFromSettings;
  try {
    const { app } = harness(); await app.onInit(); let lists = 0;
    pairing.appAuthClientFromSettings = () => ({ getDeviceList: async () => {
      lists++; return [{ sn: 'ZZ99SYNTHETIC0001', productName: '421', shared: false,
        modelCodes: [{ field: 'productType', code: 421 }] }];
    } });
    app.subscribeAppRealtime = async () => true; app.unsubscribeAppRealtime = () => {};
    const first = await app.startDualCtResearch(true, false);
    assert.equal(first.captureStart.effectiveCounterPreviewEnabled, false);
    const reused = await app.startDualCtResearch(true, true);
    assert.equal(reused.captureStart.requestedCounterPreviewEnabled, true);
    assert.equal(reused.captureStart.effectiveCounterPreviewEnabled, false);
    assert.equal(reused.captureStart.requiresRestart, true); assert.equal(lists, 1);
    app.stopDualCtResearch();
    const enabled = await app.startDualCtResearch(true, true);
    assert.equal(enabled.captureStart.effectiveCounterPreviewEnabled, true);
    assert.equal(enabled.captureStart.requiresRestart, false);
    const downgrade = await app.startDualCtResearch(true, false);
    assert.equal(downgrade.captureStart.effectiveCounterPreviewEnabled, true);
    assert.equal(downgrade.captureStart.requiresRestart, true);
    app.stopDualCtResearch();
    const off = await app.startDualCtResearch(false, true);
    assert.equal(off.captureStart.requestedCounterPreviewEnabled, false);
    assert.equal(off.captureStart.effectiveCounterPreviewEnabled, false);
    await app.onUninit();
  } finally { pairing.appAuthClientFromSettings = original; }
});

test('local Dual CT view never discovers, subscribes or uses supplied request identities/clocks', async () => {
  const { app } = harness(); await app.onInit();
  const api = require('../.homeybuild/api');
  const view = await api.dualCtResearchView({ homey: { app }, body: { sn: 'PRIVATE', now: 1, previewEnabled: true } });
  assert.equal(view.research.status, 'not_started');
  assert.equal(view.preview.enabled, false);
  assert.deepEqual(view.preview.devices, []);
  assert.equal(view.captureId, null);
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE/);
  await app.onUninit();
});

test('concurrent Start during discovery does not change preview consent or attach another capture', async () => {
  const pairing = require('../.homeybuild/lib/appAuthPairing'); const original = pairing.appAuthClientFromSettings;
  const { app } = harness(); await app.onInit(); let resolveList; let lists = 0;
  pairing.appAuthClientFromSettings = () => ({ getDeviceList: async () => {
    lists++; return new Promise(resolve => { resolveList = resolve; });
  } });
  app.subscribeAppRealtime = async () => true; app.unsubscribeAppRealtime = () => {};
  try {
    const pending = app.startDualCtResearch(false);
    const id = app.getDualCtResearchView().captureId;
    const repeated = await app.startDualCtResearch(true);
    assert.equal(repeated.status, 'discovering');
    assert.equal(repeated.captureStart.reused, true);
    assert.equal(repeated.captureStart.requiresRestart, true);
    assert.equal(repeated.captureStart.effectivePreviewEnabled, false);
    assert.equal(lists, 1); assert.equal(app.getDualCtResearchView().captureId, id);
    resolveList([{ sn: 'ZZ99SYNTHETIC0001', productName: 'Smart Meter Dual CT', shared: false }]);
    await pending;
    assert.equal(app.getDualCtResearchView().preview.enabled, false);
  } finally { pairing.appAuthClientFromSettings = original; await app.onUninit(); }
});


test('production coordination endpoints retain IDs but block cross-app starts with explicit migration reason', async () => {
  const { app } = harness(); await app.onInit();
  const result = await app.requestCoordinationWorkspace({ action: 'open', consent: true });
  assert.equal(result.reason, 'external_reader_required'); assert.equal(result.commandWrites, 0);
  assert.equal(app.requestCoordinationFlowMonitor({ action: 'status' }).reason, 'external_reader_required');
  assert.throws(() => app.requestCoordinationFlowMonitor({ action: 'start', expectedRevision: 0 }), /external_reader_required/);
  assert.equal(app.coordinationFlowMonitor, null); assert.equal(app.coordinationWorkspace, null);
  await app.onUninit();
});

test('system overview uses only explicit developer reads and retires the account on credential changes and stop', async t => {
  const {app,settings}=harness();
  const {EcoFlowClient}=require('../.homeybuild/lib/EcoFlowClient');
  const calls=[];
  const anchor='ES21TEST0001';
  t.mock.method(EcoFlowClient.prototype,'getMainSn',async sn=>{calls.push(['main',sn]);return anchor;});
  t.mock.method(EcoFlowClient.prototype,'getQuotaAll',async sn=>{calls.push(['quota',sn]);return {'powerParameterConfig-feedToGridLimitOnOff':false};});
  await app.onInit();
  const signal=new AbortController().signal;
  const epoch=app.stream5000OverviewEpoch();
  await assert.rejects(app.readStream5000Overview(anchor,signal),/unavailable/);
  assert.deepEqual(calls,[]);
  settings.get=key=>['accessKey','secretKey'].includes(key)?'synthetic':undefined;
  settings.emit('set','accessKey');
  assert.notEqual(app.stream5000OverviewEpoch(),epoch);
  const sample=await app.readStream5000Overview(anchor,signal);
  assert.equal(sample.feed,false);
  assert.deepEqual(calls,[['main',anchor],['quota',anchor],['main',anchor]]);
  await app.onUninit();
  assert.equal(app.stream5000OverviewEpoch(),undefined);
  await assert.rejects(app.readStream5000Overview(anchor,signal),/unavailable/);
  assert.equal(calls.length,3);
});

test('each new read-only system and Solar card routes the exact filter and opaque state to its device', async () => {
  const { app } = harness();
  const conditions = new Map(), triggers = new Map();
  app.homey.flow = {
    getConditionCard: id => ({ registerRunListener: fn => conditions.set(id, fn) }),
    getDeviceTriggerCard: id => ({ registerRunListener: fn => triggers.set(id, fn) }),
  };
  await app.onInit();
  const state = { id: 15, slot: 'sample' };
  const device = {
    systemStatusCondition: (kind, args) => args.device === device && args.expected === kind,
    systemAlertCurrent: (kind, args, opaque) => args.device === device && args.expected === kind && opaque === state,
  };
  for (const expected of ['source', 'activity', 'soc']) {
    assert.ok(await conditions.get('stream_5000_system_' + expected)({ device, expected }));
  }
  for (const [expected, id] of Object.entries({
    soc: 'stream_5000_soc_crossed', activity: 'stream_5000_activity_changed',
    freshness: 'stream_5000_freshness_changed', local: 'stream_5000_local_changed', disagreement: 'stream_5000_power_disagreement',
    solar: 'stream_solar_tracking_lost',
  })) {
    assert.ok(await triggers.get(id)({ device, expected }, state));
    assert.equal(await triggers.get(id)({ device, expected }, {}), false);
  }
  await app.onUninit();
});

test('comparison cards pass cached numbers through without issuing a request', async () => {
  const { app } = harness();
  const actions = new Map();
  const conditions = new Map();
  app.homey.flow = {
    getActionCard: id => ({ registerRunListener: fn => actions.set(id, fn) }),
    getConditionCard: id => ({ registerRunListener: fn => conditions.set(id, fn) }),
  };
  await app.onInit();
  const tags = { local_watts: 0, cloud_watts: -20, difference_watts: 20, receipt_gap_ms: 10 };
  const device = { compareBatteryPower: () => tags, batteryDifferenceAbove: watts => watts === 19 };
  assert.deepEqual(await actions.get('stream_5000_compare_power')({ device }), tags);
  const meter={compareProperty:(a,kind)=>[a.watts,kind]};
  assert.deepEqual(await actions.get('meter_compare_reference')({device:meter,watts:0}),[0,'grid']);
  assert.deepEqual(await actions.get('meter_ev_headroom')({device:meter,watts:321}),[321,'ev']);
  assert.deepEqual(await actions.get('stream_hourly_yield')({device:{hourlyYield:()=>({measured_wh:25})}}),{measured_wh:25});
  await assert.rejects(actions.get('stream_hourly_yield')({device:{hourlyYield(){throw Error('gap');}}}),/gap/);
  assert.equal(await conditions.get('stream_5000_power_difference')({ device, watts: 19 }), true);
  device.compareBatteryPower = () => { throw Error('missing'); };
  await assert.rejects(actions.get('stream_5000_compare_power')({ device }), /missing/);
  await app.onUninit();
});

test('developer toggle, key removal and rotation retain only current listeners, including registration while disabled', async t => {
  const { EcoFlowMqtt } = require('../.homeybuild/lib/EcoFlowMqtt');
  const { app, settings } = harness();
  const config = { accessKey: 'fake', secretKey: 'fake', mqtt_enabled: false };
  settings.get = k => config[k];
  const connected = [];
  t.mock.method(EcoFlowMqtt.prototype, 'connect', async function () { connected.push(this); });
  await app.onInit();
  t.after(() => app.onUninit());
  const update = async (key, value) => {
    config[key] = value;
    settings.emit(value === null ? 'unset' : 'set', key);
    await app.applyConnectionSettings();
  };
  let live = true;
  const regular = () => {}; const removed = () => {}; const moved = () => {}; const status = () => {};
  await app.subscribeRealtime('A', regular, status);
  await app.subscribeRealtime('A', regular, status);
  assert.equal(app.realtime.size, 1);
  assert.equal(app.pendingRealtime, 0);
  await app.subscribeRealtime('A', removed);
  await app.subscribeRealtime('B', moved, undefined, () => live);
  await app.subscribeRealtime('C', moved, undefined, () => { if (!live) throw Error('disposed'); return true; });
  assert.equal(connected.length, 0);
  app.unsubscribeRealtime('A', removed);
  live = false;
  await update('mqtt_enabled', true);
  const old = app.mqtt;
  assert.ok(old);
  assert.deepEqual([...old.quotaHandlers.get('A')], [regular]);
  assert.equal(old.quotaHandlers.has('B'), false);
  assert.equal(old.quotaHandlers.has('C'), false);
  assert.equal(old.statusHandlers.get('A').size, 1);
  await update('mqtt_enabled', false);
  assert.equal(old.ended, true);
  assert.equal(old.hasSubscribers, false);
  assert.equal(app.mqtt, null);
  await update('mqtt_enabled', true);
  const enabled = app.mqtt;
  assert.deepEqual([...enabled.quotaHandlers.get('A')], [regular]);
  await update('secretKey', 'replacement');
  const rotated = app.mqtt;
  assert.equal(enabled.ended, true);
  assert.deepEqual([...rotated.quotaHandlers.get('A')], [regular]);
  config.accessKey = null; settings.emit('unset', 'accessKey');
  assert.equal(app.mqtt, null, 'retired before debounce');
  assert.equal(app.mqttCredsKey, '');
  assert.equal(rotated.ended, true);
  app.unsubscribeRealtime('A', regular, status);
  await update('accessKey', 'again');
  assert.equal(app.mqtt, null);
});

test('removing credentials cancels developer retries and stale timer callbacks', async t => {
  const { EcoFlowClient } = require('../.homeybuild/lib/EcoFlowClient');
  const { app, settings } = harness();
  const config = { accessKey: 'fake', secretKey: 'fake' };
  settings.get = k => config[k];
  const fetch = t.mock.method(EcoFlowClient.prototype, 'getCertification', async () => { throw Error('synthetic'); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await app.onInit();
  t.after(() => app.onUninit());
  await app.subscribeRealtime('A', () => {});
  const old = app.mqtt;
  assert.ok(old.recovering);
  config.secretKey = null; settings.emit('unset', 'secretKey');
  assert.equal(old.recovering, false);
  t.mock.timers.tick(310000);
  assert.equal(fetch.mock.callCount(), 1);
});

test('2.20 registered planning cards use real Flow arguments and reject inverted missing evidence',async()=>{
 const {app}=harness();
 app.homey.__=key=>key;
 const conditions=new Map(),triggers=new Map(),actions=new Map();
 const listeners=map=>id=>({registerRunListener:fn=>map.set(id,fn)});
 app.homey.flow={getConditionCard:listeners(conditions),getDeviceTriggerCard:listeners(triggers),getActionCard:listeners(actions)};
 await app.onInit();
 try{
  const device={
   activityCurrent:(change,s)=>change==='recovery'&&s.id===3,
   inspectCircuit:role=>({role}),assessPeak:()=>({eligible:false,reason:'ownership'}),
   getAvailable:()=>true,energyReporter:()=> 'TESTMAIN0001',
   energyWatch:{view:now=>({usable:{value:1.5,epoch:1,at:now,until:now+20000}})},
  };
  assert.equal(await triggers.get('stream_5000_window_activity')({device,change:'recovery'},{id:3}),true);
  assert.equal(await triggers.get('stream_5000_window_activity')({device,change:'mismatch'},{id:3}),false);
  assert.deepEqual(await actions.get('meter_inspect_ct2')({device,role:'load'}),{role:'load'});
  assert.equal((await actions.get('meter_peak_preview')({device})).eligible,false);
  await assert.rejects(conditions.get('battery_plan_shortfall')({device}));
  const from=Math.floor(Date.now()/1000);
  const tags=await actions.get('battery_plan_interval')({device,kind:'none',forecast:0,watts:650,from,end:from+10800,efficiency:90,buy:1,sell:0,unit:'EUR',lifetime:300});
  assert.equal(tags.shortfall_kwh,.6);
  assert.equal(await conditions.get('battery_plan_shortfall')({device}),true);
  device.getAvailable=()=>false;
  await assert.rejects(conditions.get('battery_plan_shortfall')({device}));
  await assert.rejects(actions.get('unit_compare_pv')({device,first:1,second:2,exposure:'matched'}));
 }finally{await app.onUninit();}
});
