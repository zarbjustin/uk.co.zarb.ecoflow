'use strict';

const MIN_CAPACITY_KWH = 0.1;
const MAX_CAPACITY_KWH = 200;
const DEFAULT_EFFICIENCY_PERCENT = 92;
const MIN_EFFICIENCY_PERCENT = 50;
const MAX_EFFICIENCY_PERCENT = 100;
const MIN_DISCHARGE_POWER_W = 50;
const MAX_RUNTIME_MINUTES = 7 * 24 * 60;

function finite(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function settingNumber(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function boundedNumber(value, min, max, fallback = null) {
  const n = settingNumber(value, fallback);
  return n != null && n >= min && n <= max ? n : fallback;
}

function cap(device, id, diagnostics) {
  try {
    if (diagnostics === null || diagnostics?.[id]?.stale === true) return null;
  } catch { return null; }
  return finite(device.getCapabilityValue(id));
}

function textCap(device, id, diagnostics) {
  try {
    if (diagnostics === null || diagnostics?.[id]?.stale === true) return null;
  } catch { return null; }
  const value = device.getCapabilityValue(id);
  return value == null ? null : String(value);
}

function setting(device, id) {
  try {
    return device.getSetting(id);
  } catch (e) {
    return null;
  }
}

function percentage(value) {
  return boundedNumber(value, 0, 100);
}

function effectiveFloorSoc(backupReserve, dischargeLimit) {
  const thresholds = [percentage(backupReserve), percentage(dischargeLimit)]
    .filter((value) => value != null);
  return thresholds.length ? Math.max(...thresholds) : null;
}

function calculateEnergy({
  capacityKwh, soc, backupReserve, dischargeLimit,
}) {
  const capacity = boundedNumber(capacityKwh, MIN_CAPACITY_KWH, MAX_CAPACITY_KWH);
  const charge = percentage(soc);
  const floor = effectiveFloorSoc(backupReserve, dischargeLimit);
  if (capacity == null || charge == null || floor == null) {
    return {
      capacityKwh: capacity,
      storedEnergyKwh: capacity != null && charge != null ? capacity * charge / 100 : null,
      usableEnergyKwh: null,
      effectiveFloorSoc: floor,
    };
  }
  return {
    capacityKwh: capacity,
    storedEnergyKwh: capacity * charge / 100,
    usableEnergyKwh: capacity * Math.max(0, charge - floor) / 100,
    effectiveFloorSoc: floor,
  };
}

function efficiencyPercent(value) {
  return boundedNumber(
    value,
    MIN_EFFICIENCY_PERCENT,
    MAX_EFFICIENCY_PERCENT,
    DEFAULT_EFFICIENCY_PERCENT,
  );
}

function calculateRuntimeMinutes({
  usableEnergyKwh,
  batteryPowerW,
  efficiency = DEFAULT_EFFICIENCY_PERCENT,
}) {
  const energy = finite(usableEnergyKwh);
  const power = finite(batteryPowerW);
  const efficiencyValue = efficiencyPercent(efficiency);
  if (energy == null || energy < 0 || power == null || power >= -MIN_DISCHARGE_POWER_W) return null;
  const minutes = energy * 1000 * (efficiencyValue / 100) / Math.abs(power) * 60;
  return Number.isFinite(minutes) && minutes >= 0 && minutes <= MAX_RUNTIME_MINUTES ? minutes : null;
}

function reportedRuntimeMinutes(value) {
  const minutes = finite(value);
  return minutes != null && minutes >= 0 && minutes <= MAX_RUNTIME_MINUTES ? minutes : null;
}

function selectRuntime({
  usableEnergyKwh,
  batteryPowerW,
  efficiency = DEFAULT_EFFICIENCY_PERCENT,
  reportedMinutes,
}) {
  const calculated = calculateRuntimeMinutes({ usableEnergyKwh, batteryPowerW, efficiency });
  if (calculated != null) return { minutes: calculated, source: 'calculated' };
  const reported = reportedRuntimeMinutes(reportedMinutes);
  if (reported != null) return { minutes: reported, source: 'device_reported' };
  return { minutes: null, source: null };
}

function pickDevice(homey, query, originalOnly) {
  const devices = [];
  let incomplete = false;
  for (const id of originalOnly ? ['stream'] : ['stream', 'stream_5000_system']) {
    try {
      devices.push(...homey.drivers.getDriver(id).getDevices());
    } catch {
      incomplete = true;
    }
  }
  const missing = originalOnly ? 'original_required' : 'device_not_found';
  if (query.deviceId != null && query.deviceId !== '') {
    if (typeof query.deviceId !== 'string') return { error: 'select_device' };
    const matches = devices.filter(device => {
      try { return device.getId() === query.deviceId; } catch { return false; }
    });
    if (matches.length === 1) return { device: matches[0] };
    return { error: incomplete ? 'unavailable' : missing };
  }
  // An incomplete inventory cannot establish uniqueness or a stable legacy index.
  if (incomplete) return { error: 'unavailable' };
  if (!devices.length) return { error: originalOnly ? 'original_required' : 'no_device' };
  if (query.index != null && query.index !== '') {
    const index = query.index;
    if (!['string', 'number'].includes(typeof index) || !/^[1-9][0-9]*$/.test(String(index))
      || Number(index) > devices.length) return { error: 'select_device' };
    return { device: devices[Number(index) - 1] };
  }
  return devices.length === 1 ? { device: devices[0] } : { error: 'select_device' };
}

// Only the live diagram is allowed to use local readings. Forecasts, control
// inputs and accounting must never consume this display projection.
function liveReading(view) {
  if (!view || !view.validMs || !view.readings) return { ok: false, reason: 'unavailable' };
  const r = view.readings;
  const local = r.systemBatteryW?.source === 'local';
  return {
    battery: finite(r.systemBatteryW?.value),
    powerAgeSec: finite(r.systemBatteryW?.ageSec),
    soc: finite(r.systemSoc?.value),
    home: finite(r.systemLoadW?.value),
    solar: finite(r.systemPvW?.value),
    grid: finite(r.systemGridW?.value),
    state: local ? null : view.reportedState,
    localView: {
      source: view.source, timing: view.timing, batteryLocal: local, validMs: view.validMs,
      socLocal: r.systemSoc?.source === 'local', opposite: view.opposite === true,
      gridLocal: r.systemGridW?.source === 'local', solarLocal: r.systemPvW?.source === 'local',
      referenceW: local && view.differenceW != null ? finite(view.reference?.value) : null,
    },
  };
}

function liveDiagram(d, view) {
  const first = liveReading(view);
  if (first.ok === false) return first;
  // Send display values only. Diagnostics, counter snapshots and identifiers stay out of the widget.
  return { ok: true, name: d.getName(), available: true, ...first, later: (view.later || []).map(liveReading) };
}

function streamData(homey, query = {}, { originalOnly = false, liveMonitor = false } = {}) {
  const picked = pickDevice(homey, query, originalOnly);
  if (picked.error) return { ok: false, reason: picked.error };
  const d = picked.device;
  if (liveMonitor && !originalOnly && typeof d.getLocalMonitoring === 'function'
    && setting(d, 'local_monitoring_enabled') === true && setting(d, 'local_widget_cloud_only') !== true) {
    let payload;
    try {
      payload = liveDiagram(d, d.getLocalMonitoring(true));
    } catch {
      payload = { ok: false, reason: 'unavailable' };
    }
    // Count the response actually prepared, independently for watts and SOC.
    // The optional diagnostics must never prevent a valid widget response.
    const source = (value, local) => Number.isFinite(value) ? local ? 'local' : 'fallback' : 'missing';
    try {
      d.recordDiagramSources?.(source(payload.battery, payload.localView?.batteryLocal),
        source(payload.soc, payload.localView?.socLocal));
    } catch { /* No diagnostic evidence. */ }
    return payload;
  }
  if (!d.getAvailable()) return { ok: false, reason: 'unavailable' };
  let diagnostics;
  try { diagnostics = d.getReadingDiagnostics?.(); } catch { diagnostics = null; }
  const read = id => cap(d, id, diagnostics);
  const fresh = id => diagnostics?.[id]?.stale === false ? read(id) : null;
  const text = id => textCap(d, id, diagnostics);
  const grid = fresh('measure_power.grid');
  const battery = fresh('measure_power');
  const solar = fresh('measure_power.pv');
  const home = fresh('measure_power.load');
  const soc = fresh('measure_battery');
  const is5000 = typeof d.getConfigurationDiagnostics === 'function';
  let monitoring;
  try { monitoring = d.getMonitoringTrialDiagnostics?.(); } catch { monitoring = { enabled: true }; }
  const monitoringTrial = monitoring?.enabled === true;
  const monitoringGuarded = monitoringTrial || monitoring?.rollbackAwaitingFreshOriginal === true;
  let configuration;
  try { configuration = d.getConfigurationDiagnostics?.(); } catch { /* Unknown, no private errors. */ }
  const reported = (key) => {
    const entry = configuration?.source === 'captured_app_protocol' ? configuration.values?.[key] : null;
    return entry?.stale === false ? entry.value : null;
  };
  const backupReserve = monitoringGuarded ? null
    : is5000 ? percentage(finite(reported('backupReservePct'))) : fresh('backup_reserve_soc');
  const dischargeLimit = monitoringGuarded ? null
    : is5000 ? percentage(finite(reported('minDischargeSocPct'))) : fresh('discharge_limit');
  const reserveEnabled = reported('backupReserveEnabled');
  let reserveForEstimate = backupReserve;
  if (is5000 && reserveEnabled === false) reserveForEstimate = 0;
  if (is5000 && reserveEnabled !== true && reserveEnabled !== false) reserveForEstimate = null;
  // Original-source control limits are not validated for the combined reporter.
  const floorKnown = !monitoringGuarded && reserveForEstimate != null && dischargeLimit != null;
  const dischargeRemaining = fresh('discharge_remaining');
  const energy = calculateEnergy({
    capacityKwh: setting(d, 'installed_capacity_kwh'),
    soc,
    backupReserve: floorKnown ? reserveForEstimate : null,
    dischargeLimit: floorKnown ? dischargeLimit : null,
  });
  const efficiency = efficiencyPercent(setting(d, 'discharge_efficiency_percent'));
  const runtime = selectRuntime({
    usableEnergyKwh: energy.usableEnergyKwh,
    batteryPowerW: battery,
    efficiency,
    reportedMinutes: dischargeRemaining,
  });

  return {
    ok: true,
    name: d.getName(),
    available: true,
    powerAgeSec: battery == null ? null : finite(diagnostics?.measure_power?.ageSec),
    monitoringTrial,
    monitoringGuarded,
    controlsAvailable: !monitoringGuarded && !is5000,
    readingScope: monitoringTrial ? 'selected_system_trial' : monitoringGuarded ? 'rollback_wait' : 'paired_installation',
    accountingScope: monitoringGuarded ? 'original_source_unverified_combined_scope' : 'paired_source',
    grid,
    gridImport: grid == null ? null : Math.max(0, grid),
    gridExport: grid == null ? null : Math.max(0, -grid),
    solar,
    home,
    battery,
    batteryCharge: battery == null ? null : Math.max(0, battery),
    batteryDischarge: battery == null ? null : Math.max(0, -battery),
    soc,
    state: diagnostics?.battery_charging_state?.stale === false ? text('battery_charging_state') : null,
    mode: monitoringGuarded ? null : is5000 ? (['self_powered', 'intelligent_plus', 'custom'].includes(reported('mode')) ? reported('mode') : null)
      : diagnostics?.operating_mode?.stale === false ? text('operating_mode') : null,
    feedIn: monitoringGuarded || is5000 || diagnostics?.feed_in_control?.stale !== false
      || typeof d.getCapabilityValue('feed_in_control') !== 'boolean' ? null : d.getCapabilityValue('feed_in_control'),
    backupReserve,
    chargeLimit: monitoringGuarded ? null : is5000 ? percentage(finite(reported('maxChargeSocPct'))) : fresh('charge_limit'),
    dischargeLimit,
    chargeRemaining: fresh('charge_remaining'),
    dischargeRemaining,
    ...energy,
    dischargeEfficiencyPercent: efficiency,
    timeToEmpty: runtime.minutes,
    timeToEmptySource: runtime.source,
    solarToday: read('energy_solar_today'),
    consumptionToday: read('energy_consumption_today'),
    gridImportToday: read('energy_grid_import_today'),
    gridExportToday: read('energy_grid_export_today'),
    savingsToday: read('energy_savings_today'),
    co2Today: read('co2_today'),
    independence: read('energy_independence'),
    solarForecastToday: read('solar_forecast_today'),
    solarForecastTomorrow: read('solar_forecast_tomorrow'),
    priceNow: read('tariff_price_now'),
    forecastTarget: settingNumber(query.target, null),
  };
}

// These cards only use the selected Home Battery. Never borrow a neighbouring
// installation, persist a sample or return a raw session or source identifier.
function summaryData(homey, query = {}) {
  const unavailable = { ok: false, reason: 'unavailable' };
  if (typeof query.deviceId !== 'string' || !query.deviceId) return { ok: false, reason: 'select_device' };
  const picked = pickDevice(homey, query, false);
  if (picked.error) return { ok: false, reason: picked.error };
  try {
    const d = picked.device;
    const now = Date.now();
    const view = d.energyWatch.view(now);
    const deadlines = [];
    const field = sample => {
      if (!sample || sample.epoch == null || finite(sample.value) == null || finite(sample.at) == null
        || sample.at <= 0 || sample.at > now || finite(sample.until) == null || sample.until <= now) return null;
      deadlines.push(sample.until);
      return sample.value;
    };
    const soc = field(view.charge);
    const watts = field(view.power);
    const usable = field(view.usable);
    const space = field(view.space);
    const local = setting(d, 'local_monitoring_enabled') === true ? d.getLocalMonitoring?.() : null;
    const localStatus = typeof d.getLocalMonitoring !== 'function' ? 'na'
      : setting(d, 'local_monitoring_enabled') !== true ? 'off'
        : local?.validMs > 0 && ['local', 'mixed'].includes(local.source) ? 'receiving' : 'waiting';
    if (localStatus === 'receiving') deadlines.push(now + local.validMs);
    const advice = d.widgetWindow?.(now);
    const planned = finite(advice?.kwh) !== null && advice.kwh >= 0 && advice.kwh <= 2400
      && finite(advice.remainingMs) > 0 && typeof advice.solar === 'boolean';
    if (planned) deadlines.push(now + advice.remainingMs);
    const ttl = Math.min(15000, ...deadlines.map(t => t - now));
    const minutes = calculateRuntimeMinutes({ usableEnergyKwh: usable, batteryPowerW: watts,
      efficiency: efficiencyPercent(setting(d, 'discharge_efficiency_percent')) });
    const filling = space != null && watts >= MIN_DISCHARGE_POWER_W ? Math.ceil(60000 * space / watts) : null;
    const detail = {};
    try {
      const proof = d.widgetCheckSummary?.();
      if (proof && ['compared','gap','scope','expired','unavailable'].includes(proof.checked)) {
        detail.checked = proof.checked;
        if (proof.checked === 'compared' && Number.isInteger(proof.matched)
          && proof.matched >= 0 && proof.matched <= 5) detail.matched = proof.matched;
      }
      if (proof && local && [proof.lost,proof.returned].every(n => Number.isSafeInteger(n) && n >= 0)
        && proof.lost > 0 && proof.returned <= proof.lost) {
        detail.lost = proof.lost;
        detail.returned = proof.returned;
      }
    } catch { /* Optional history cannot invalidate live data. */ }
    return {
      ok: true, name: d.getName(), soc, watts, usable, space, ttl, localStatus, ...detail,
      ...(planned ? { gapKwh: advice.kwh, withSolar: advice.solar } : {}),
      powerAge: watts == null ? null : Math.floor((now - view.power.at) / 1000),
      socAge: soc == null ? null : Math.floor((now - view.charge.at) / 1000),
      toFloor: minutes == null ? null : Math.floor(minutes), toLimit: filling != null && filling <= MAX_RUNTIME_MINUTES ? filling : null,
    };
  } catch { return unavailable; }
}

module.exports = {
  summaryData,
  DEFAULT_EFFICIENCY_PERCENT,
  MAX_RUNTIME_MINUTES,
  MIN_DISCHARGE_POWER_W,
  calculateEnergy,
  calculateRuntimeMinutes,
  effectiveFloorSoc,
  selectRuntime,
  streamData,
};
