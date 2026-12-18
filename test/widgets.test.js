'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  DEFAULT_EFFICIENCY_PERCENT,
  MAX_RUNTIME_MINUTES,
  MIN_DISCHARGE_POWER_W,
  calculateEnergy,
  calculateRuntimeMinutes,
  effectiveFloorSoc,
  selectRuntime,
  streamData,
} = require('../widgets/stream_common');

function device(id, name, { capabilities = {}, settings = {} } = {}) {
  return {
    getId: () => id,
    getName: () => name,
    getAvailable: () => true,
    getCapabilityValue: (capability) => capabilities[capability] ?? null,
    getReadingDiagnostics: () => Object.fromEntries(Object.keys(capabilities).map(cap => [cap, { stale: false }])),
    getSetting: (setting) => settings[setting] ?? null,
  };
}

function homey(streamDevices, unitDevices = [], stream5000Systems = []) {
  return {
    drivers: {
      getDriver: (id) => ({
        getDevices: () => {
          if (id === 'stream') return streamDevices;
          if (id === 'stream_5000_system') return stream5000Systems;
          return unitDevices;
        },
      }),
    },
  };
}

test('widget feed-in and battery estimates preserve unknown or expired source evidence', () => {
  for (const value of [null, undefined, 'true', 1]) {
    const d = device('one', 'Battery', { capabilities: { feed_in_control: value } });
    assert.equal(streamData(homey([d])).feedIn, null);
  }
  const d = device('one', 'Battery', { capabilities: {
    feed_in_control: false, measure_battery: 80, measure_power: -1000, backup_reserve_soc: 20, discharge_limit: 10,
  }, settings: { installed_capacity_kwh: 10 } });
  d.getReadingDiagnostics = () => ({ measure_power: { stale: false } });
  const report = streamData(homey([d]));
  assert.equal(report.feedIn, null);
  assert.equal(report.soc, null);
  assert.equal(report.usableEnergyKwh, null);
  assert.equal(report.timeToEmpty, null);
});

test('widget usable energy and calculated runtime require both independently fresh original limits', () => {
  for (const expired of ['backup_reserve_soc', 'discharge_limit']) {
    const capabilities = { measure_battery: 80, measure_power: -1000, backup_reserve_soc: 60, discharge_limit: 10 };
    const d = device('one', 'Battery', { capabilities, settings: { installed_capacity_kwh: 10 } });
    assert.equal(streamData(homey([d])).usableEnergyKwh, 2);
    d.getReadingDiagnostics = () => Object.fromEntries(Object.keys(capabilities).map(cap => [cap, { stale: cap === expired }]));
    const report = streamData(homey([d]));
    assert.equal(report.soc, 80, 'SOC remains fresh when only a limit expires');
    assert.equal(report.storedEnergyKwh, 8);
    assert.equal(report.usableEnergyKwh, null);
    assert.equal(report.effectiveFloorSoc, null);
    assert.equal(report.timeToEmpty, null);
  }
});

test('5000 widgets consume fresh reported settings and honour reserve enabled state', () => {
  const aggregate = device('five', '5000 Home Battery', { capabilities: { measure_battery: 80, measure_power: -400 },
    settings: { installed_capacity_kwh: 5, discharge_efficiency_percent: 100 } });
  let enabled = true;
  aggregate.getConfigurationDiagnostics = () => ({ source: 'captured_app_protocol', values: {
    mode: { value: 'custom', stale: false }, maxChargeSocPct: { value: 95, stale: false },
    minDischargeSocPct: { value: 10, stale: false }, backupReservePct: { value: 30, stale: false },
    backupReserveEnabled: { value: enabled, stale: false },
  } });
  const report = streamData(homey([], [], [aggregate]));
  assert.equal(report.mode, 'custom');
  assert.equal(report.chargeLimit, 95);
  assert.equal(report.usableEnergyKwh, 2.5);
  enabled = false;
  assert.equal(streamData(homey([], [], [aggregate])).usableEnergyKwh, 3.5);
  enabled = null;
  assert.equal(streamData(homey([], [], [aggregate])).usableEnergyKwh, null);
});

test('monitoring trial does not mix combined SOC/power with original control-floor runtime estimates', () => {
  const aggregate = device('mixed', 'Home Battery', { capabilities: { measure_battery: 53, measure_power: -300,
    backup_reserve_soc: 10, discharge_limit: 5 }, settings: { installed_capacity_kwh: 10 } });
  aggregate.getMonitoringTrialDiagnostics = () => ({ enabled: true });
  const report = streamData(homey([aggregate]));
  assert.equal(report.soc, 53);
  assert.equal(report.battery, -300);
  assert.equal(report.usableEnergyKwh, null);
  assert.equal(report.timeToEmpty, null);
  assert.equal(report.mode, null);
  assert.equal(report.backupReserve, null);
  assert.equal(report.chargeLimit, null);
  assert.equal(report.dischargeLimit, null);
  assert.equal(report.feedIn, null);
  assert.equal(report.controlsAvailable, false);
});

test('widgets compute freshness once per response and trial tariff advice stays monitoring-only', async () => {
  const aggregate = device('mixed', 'Home Battery', { capabilities: { measure_battery: 53, measure_power: -300,
    backup_reserve_soc: 80, tariff_price_now: -5, operating_mode: 'custom', feed_in_control: true } });
  let checks = 0;
  aggregate.getReadingDiagnostics = () => { checks++; return {}; };
  aggregate.getMonitoringTrialDiagnostics = () => ({ enabled: true });
  const ctx = { homey: homey([aggregate]) };
  const report = await require('../widgets/stream_tariff_opportunity/api').getTariffOpportunity(ctx);
  assert.equal(checks, 1);
  assert.equal(report.recommendation, 'Monitoring trial');
  assert.match(report.reason, /no charging recommendation/);
  assert.equal(report.mode, null); assert.equal(report.feedIn, null);
});

test('rollback does not revive reserve advice or original controls before fresh recovery', async () => {
  const aggregate = device('mixed', 'Home Battery', { capabilities: { measure_battery: 53, measure_power: -300,
    backup_reserve_soc: 80, tariff_price_now: -5, operating_mode: 'custom' } });
  aggregate.getMonitoringTrialDiagnostics = () => ({ enabled: false, rollbackAwaitingFreshOriginal: true });
  const report = await require('../widgets/stream_tariff_opportunity/api').getTariffOpportunity({ homey: homey([aggregate]) });
  assert.equal(report.controlsAvailable, false); assert.equal(report.backupReserve, null);
  assert.equal(report.mode, null); assert.equal(report.recommendation, 'Awaiting original readings');
  aggregate.getMonitoringTrialDiagnostics = () => { throw Error('PRIVATE'); };
  assert.equal(streamData(homey([aggregate])).controlsAvailable, false);
});

test('5000 widget settings and power fail closed when stale, absent or diagnostics fail', () => {
  const aggregate = device('five', '5000 Home Battery', { capabilities: { measure_battery: 80, measure_power: -400 },
    settings: { installed_capacity_kwh: 5 } });
  aggregate.getConfigurationDiagnostics = () => ({ source: 'captured_app_protocol', values: {
    mode: { value: 'custom', stale: true }, backupReserveEnabled: { value: true, stale: true },
    backupReservePct: { value: 30, stale: true }, minDischargeSocPct: { value: 10, stale: false },
  } });
  aggregate.getReadingDiagnostics = () => ({ measure_power: { stale: true } });
  let report = streamData(homey([], [], [aggregate]));
  assert.equal(report.battery, null);
  assert.equal(report.mode, null);
  assert.equal(report.usableEnergyKwh, null);
  assert.equal(report.timeToEmpty, null);
  aggregate.getConfigurationDiagnostics = () => { throw new Error('PRIVATE'); };
  aggregate.getReadingDiagnostics = () => { throw new Error('PRIVATE'); };
  report = streamData(homey([], [], [aggregate]));
  assert.equal(report.soc, null);
  assert.ok(!JSON.stringify(report).includes('PRIVATE'));
});

test('streamData selects a stable widget device id with index fallback', () => {
  const devices = [device('one', 'First'), device('two', 'Second')];
  assert.equal(streamData(homey(devices), { deviceId: 'two' }).name, 'Second');
  assert.equal(streamData(homey(devices), { index: '2' }).name, 'Second');
  assert.deepEqual(streamData(homey(devices), { deviceId: 'missing' }), {
    ok: false,
    reason: 'device_not_found',
  });
});

test('streamData never resolves a physical STREAM Unit id as an aggregate system', () => {
  const aggregate = device('system-main-sn', 'Home Battery');
  const unit = device('physical-unit-sn', 'Physical Unit');
  assert.equal(streamData(homey([aggregate], [unit]), { deviceId: aggregate.getId() }).name, 'Home Battery');
  assert.deepEqual(streamData(homey([aggregate], [unit]), { deviceId: unit.getId() }), {
    ok: false,
    reason: 'device_not_found',
  });
});

test('streamData resolves a STREAM 5000 installation aggregate alongside BK systems', () => {
  const bk = device('bk-system', 'BK Home Battery');
  const es22 = device('es22-system', '5000 Home Battery');
  assert.equal(streamData(homey([bk], [], [es22]), { deviceId: es22.getId() }).name, '5000 Home Battery');
});

test('widget manifests admit STREAM 5000 only where its aggregate telemetry is sufficient', () => {
  const commonAggregateMarker = 'measure_power';
  const bkRichAggregateMarker = 'measure_power.from_battery';
  const streamManifest = require('../drivers/stream/driver.compose.json');
  const unitManifest = require('../drivers/stream_unit/driver.compose.json');
  const stream5000Manifest = require('../drivers/stream_5000_system/driver.compose.json');
  const stream5000UnitManifest = require('../drivers/stream_5000_unit/driver.compose.json');
  assert.ok(streamManifest.capabilities.includes(commonAggregateMarker));
  assert.ok(stream5000Manifest.capabilities.includes(commonAggregateMarker));
  assert.equal(unitManifest.capabilities.includes(commonAggregateMarker), false);
  assert.deepEqual(unitManifest.energy, { batteries: ['INTERNAL'] });
  assert.equal(stream5000UnitManifest.capabilities.includes('measure_power'), false);
  assert.deepEqual(stream5000UnitManifest.energy, { batteries: ['INTERNAL'] });
  const capacity = streamManifest.settings.find((item) => item.id === 'installed_capacity_kwh');
  const efficiency = streamManifest.settings.find((item) => item.id === 'discharge_efficiency_percent');
  assert.equal(Object.hasOwn(capacity, 'value'), false);
  assert.deepEqual([capacity.min, capacity.max], [0.1, 200]);
  assert.deepEqual([efficiency.value, efficiency.min, efficiency.max], [92, 50, 100]);

  for (const widgetId of ['stream_battery_plan', 'stream_flow']) {
    const manifest = require(path.join('..', 'widgets', widgetId, 'widget.compose.json'));
    assert.equal(manifest.devices.filter.class, 'battery');
    assert.equal(manifest.devices.filter.capabilities, commonAggregateMarker);
    const eligible = require('../app.json').drivers.filter(d => d.class === manifest.devices.filter.class
      && d.capabilities.includes(manifest.devices.filter.capabilities));
    assert.deepEqual(eligible.map(d => d.id).sort(), ['stream', 'stream_5000_system']);
  }
  for (const widgetId of ['stream_balance', 'stream_solar_forecast', 'stream_tariff_opportunity']) {
    const manifest = require(path.join('..', 'widgets', widgetId, 'widget.compose.json'));
    assert.equal(manifest.devices.filter.capabilities, bkRichAggregateMarker);
  }
});

test('energy estimates use capacity, SOC and the greatest non-discharge floor', () => {
  const zeroFloor = calculateEnergy({
    capacityKwh: 9.6,
    soc: 26,
    backupReserve: 0,
    dischargeLimit: 0,
  });
  assert.equal(zeroFloor.storedEnergyKwh, 2.496);
  assert.equal(zeroFloor.usableEnergyKwh, 2.496);
  assert.equal(zeroFloor.effectiveFloorSoc, 0);

  const reserved = calculateEnergy({
    capacityKwh: 10,
    soc: 50,
    backupReserve: 20,
    dischargeLimit: 30,
  });
  assert.equal(reserved.storedEnergyKwh, 5);
  assert.equal(reserved.usableEnergyKwh, 2);
  assert.equal(reserved.effectiveFloorSoc, 30);

  assert.equal(calculateEnergy({
    capacityKwh: 10,
    soc: 20,
    backupReserve: 30,
    dischargeLimit: 10,
  }).usableEnergyKwh, 0);
});

test('energy estimates stay unavailable for missing or invalid capacity', () => {
  for (const capacityKwh of [null, '', 0, -1, 201, Number.NaN]) {
    const estimate = calculateEnergy({
      capacityKwh,
      soc: 50,
      backupReserve: 0,
      dischargeLimit: 0,
    });
    assert.equal(estimate.storedEnergyKwh, null);
    assert.equal(estimate.usableEnergyKwh, null);
  }
});

test('unknown reserve floor keeps usable energy unknown and uses device runtime', () => {
  assert.equal(effectiveFloorSoc(null, null), null);
  assert.deepEqual(calculateEnergy({
    capacityKwh: 9.6,
    soc: 80,
    backupReserve: null,
    dischargeLimit: null,
  }), {
    capacityKwh: 9.6,
    storedEnergyKwh: 7.68,
    usableEnergyKwh: null,
    effectiveFloorSoc: null,
  });

  const aggregate = device('system', 'Home Battery', {
    capabilities: {
      measure_battery: 80,
      measure_power: -500,
      discharge_remaining: 240,
    },
    settings: {
      installed_capacity_kwh: 9.6,
      discharge_efficiency_percent: 92,
    },
  });
  const data = streamData(homey([aggregate]), { deviceId: 'system' });
  assert.equal(data.storedEnergyKwh, 7.68);
  assert.equal(data.usableEnergyKwh, null);
  assert.equal(data.effectiveFloorSoc, null);
  assert.equal(data.timeToEmpty, 240);
  assert.equal(data.timeToEmptySource, 'device_reported');
});

test('runtime calculation follows the discharge sign convention and efficiency', () => {
  const exact = calculateRuntimeMinutes({
    usableEnergyKwh: 9.6 * 0.26,
    batteryPowerW: -420,
    efficiency: 100,
  });
  assert.ok(Math.abs(exact - 356.57142857142856) < 1e-9);

  const defaultEfficiency = calculateRuntimeMinutes({
    usableEnergyKwh: 9.6 * 0.26,
    batteryPowerW: -420,
  });
  assert.ok(Math.abs(defaultEfficiency - exact * DEFAULT_EFFICIENCY_PERCENT / 100) < 1e-9);
});

test('runtime calculation rejects idle, charging, invalid and excessive estimates', () => {
  assert.equal(calculateRuntimeMinutes({
    usableEnergyKwh: 2,
    batteryPowerW: -(MIN_DISCHARGE_POWER_W - 1),
  }), null);
  assert.equal(calculateRuntimeMinutes({
    usableEnergyKwh: 2,
    batteryPowerW: -MIN_DISCHARGE_POWER_W,
  }), null);
  assert.equal(calculateRuntimeMinutes({ usableEnergyKwh: 2, batteryPowerW: 420 }), null);
  assert.equal(calculateRuntimeMinutes({ usableEnergyKwh: Number.NaN, batteryPowerW: -420 }), null);
  assert.equal(calculateRuntimeMinutes({
    usableEnergyKwh: 200,
    batteryPowerW: -(MIN_DISCHARGE_POWER_W + 1),
  }), null);
});

test('runtime selection prefers calculation and otherwise labels device fallback', () => {
  assert.deepEqual(selectRuntime({
    usableEnergyKwh: 2.496,
    batteryPowerW: -420,
    efficiency: 100,
    reportedMinutes: 5460,
  }), {
    minutes: 356.57142857142856,
    source: 'calculated',
  });
  assert.deepEqual(selectRuntime({
    usableEnergyKwh: null,
    batteryPowerW: -420,
    reportedMinutes: 5460,
  }), {
    minutes: 5460,
    source: 'device_reported',
  });
  assert.deepEqual(selectRuntime({
    usableEnergyKwh: 2,
    batteryPowerW: -20,
    reportedMinutes: 120,
  }), {
    minutes: 120,
    source: 'device_reported',
  });
  assert.deepEqual(selectRuntime({
    usableEnergyKwh: 2,
    batteryPowerW: 420,
    reportedMinutes: 120,
  }), {
    minutes: 120,
    source: 'device_reported',
  });
  assert.deepEqual(selectRuntime({
    usableEnergyKwh: 2,
    batteryPowerW: 420,
    reportedMinutes: MAX_RUNTIME_MINUTES + 1,
  }), {
    minutes: null,
    source: null,
  });
});

test('streamData exposes stored, usable and preferred runtime data', () => {
  const aggregate = device('system', 'Home Battery', {
    capabilities: {
      measure_battery: 26,
      measure_power: -420,
      backup_reserve_soc: 0,
      discharge_limit: 0,
      discharge_remaining: 5460,
    },
    settings: {
      installed_capacity_kwh: 9.6,
      discharge_efficiency_percent: 100,
    },
  });
  const data = streamData(homey([aggregate]), { deviceId: 'system' });
  assert.equal(data.storedEnergyKwh, 2.496);
  assert.equal(data.usableEnergyKwh, 2.496);
  assert.ok(Math.abs(data.timeToEmpty - 356.57142857142856) < 1e-9);
  assert.equal(data.timeToEmptySource, 'calculated');
  assert.equal(data.dischargeRemaining, 5460);
});

test('original STREAM widget capacity uses the selected installation setting, never device count or another space', () => {
  const settings = { installed_capacity_kwh: 3.84 };
  const capabilities = { measure_battery: 50, backup_reserve_soc: 0, discharge_limit: 0 };
  const selected = device('original-system', 'Original system', { settings, capabilities });
  const other = device('separate-space', 'Separate space', {
    settings: { installed_capacity_kwh: 10 }, capabilities: { measure_battery: 100 },
  });
  const units = [device('unit-a', 'AC Pro A'), device('unit-b', 'AC Pro B')];
  const host = homey([other, selected], units);
  const first = streamData(host, { deviceId: 'original-system' });
  assert.equal(first.capacityKwh, 3.84);
  assert.equal(first.storedEnergyKwh, 1.92);
  assert.equal(first.usableEnergyKwh, 1.92);
  settings.installed_capacity_kwh = null;
  const unknown = streamData(host, { deviceId: 'original-system' });
  assert.equal(unknown.capacityKwh, null);
  assert.equal(unknown.storedEnergyKwh, null);
  assert.equal(unknown.soc, 50, 'missing capacity does not prevent live percentage updates');
});

test('no silent reassignment across original and 5000 installations or changed reporters', () => {
  const first = device('first', 'Office');
  const second = device('second', 'House', { capabilities: { measure_battery: 0, measure_power: 0 } });
  const host = homey([first], [], [second]);
  assert.deepEqual(streamData(host), { ok: false, reason: 'select_device' });
  for (const index of ['0', '3', '2x', '-1']) assert.equal(streamData(host, { index }).ok, false);
  const select = { deviceId: 'second', index: 1 };
  second.getAggregateSourceSn = () => 'ES21NEW';
  assert.equal(streamData(host, select).soc, 0);
  assert.equal(streamData(host, select).name, 'House');
  second.getReadingDiagnostics = () => ({ measure_battery: { stale: true }, measure_power: { stale: true } });
  assert.equal(streamData(host, select).soc, null);
  assert.equal(streamData(host, select).battery, null);
  second.getAvailable = () => false;
  assert.equal(streamData(host, select).reason, 'unavailable');
  assert.equal(streamData(homey([first]), select).reason, 'device_not_found');
  assert.equal(streamData(homey([first, first]), { deviceId: 'first' }).ok, false);
});

test('history widgets require original Home Battery, including when a 5000 or only a monitor is paired', async () => {
  const bk = device('one', 'Office');
  const ac = device('two', 'House');
  for (const id of ['stream_balance', 'stream_tariff_opportunity', 'stream_solar_forecast']) {
    const api = Object.values(require('../widgets/' + id + '/api'))[0];
    const read = (host, query = {}) => api({ homey: host, query });
    assert.equal((await read(homey([bk], [], [ac]))).name, 'Office');
    assert.equal((await read(homey([bk], [], [ac]), { deviceId: 'two' })).reason, 'original_required');
    assert.equal((await read(homey([], [], [ac]))).reason, 'original_required');
    assert.equal((await read(homey([], [ac]))).ok, false);
  }
});

test('live power and state require affirmative per-field evidence and never borrow temperature age', () => {
  for (const model of ['ES21', 'ES22']) {
    const battery = device('paired', model, { capabilities: { measure_battery: 0, measure_power: 0, battery_charging_state: 'idle' } });
    const host = homey([], [], [battery]);
    const diagnostics = { measure_battery: { stale: false }, measure_temperature: { ageSec: 0, stale: false } };
    battery.getReadingDiagnostics = () => diagnostics;
    const initial = streamData(host);
    assert.deepEqual([initial.soc, initial.battery, initial.powerAgeSec, initial.state], [0, null, null, null]);
    diagnostics.measure_power = { stale: false, ageSec: 8 };
    diagnostics.battery_charging_state = { stale: false };
    const fresh = streamData(host);
    assert.deepEqual([fresh.soc, fresh.battery, fresh.powerAgeSec, fresh.state], [0, 0, 8, 'idle']);
    diagnostics.measure_power.stale = true;
    assert.equal(streamData(host).powerAgeSec, null);
    const broken = { drivers: { getDriver: id => { if (id === 'stream') throw Error('not ready'); return { getDevices: () => [battery] }; } } };
    assert.equal(streamData(broken).reason, 'unavailable');
    assert.equal(streamData(broken, { deviceId: 'paired' }).name, model);
  }
});
