'use strict';

// Offline adapter for the existing eight-counter installation study only.
// Use on the live getDevices() result *before* serialisation. No new I/O.
// Keep the ordered totals in private evidence. Never emit IDs or error text.
const roles = [
  ['smartmeter_dual_ct_energy', 'meter_power.imported', 'meter_power.exported'],
  ['stream_5000_system', 'meter_power.charged', 'meter_power.discharged'],
  ['stream_5000_solar', 'meter_power'],
  ['stream_micro', 'meter_power'],
  ['smartmeter', 'meter_power.imported', 'meter_power.exported'],
];

const appPrefix = 'homey:app:uk.co.zarb.ecoflow:';

function mapShape(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return 'unknown';
  const proto = Object.getPrototypeOf(map);
  if (proto !== null && proto !== Object.prototype) return 'unknown';
  return Reflect.ownKeys(map).length ? 'populated' : 'empty';
}

function counter(map, cap) {
  try {
    if (!Object.hasOwn(map, cap)) return {state:'counter-missing'};
    const entry = map[cap];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return {state:'invalid-counter'};
    const value = entry.value;
    if (value === undefined) return {state:'value-missing'};
    if (value === null) return {state:'null'};
    if (!Number.isFinite(value) || value < 0) return {state:'invalid-value'};
    return {state:'present', value};
  } catch { return {state:'read-error'}; }
}

// Snapshot metadata and the value map once per device. Missing metadata must
// not hide real values, and one broken direction must not mask its sibling.
function inspect(devices, {id, driverId, caps}) {
  let available = null, declared = null, map = 'unknown';
  const rows = read => caps.map(cap => ({
    available, declared:declared ? declared.has(cap) : null, map, value:null, ...read(cap),
  }));
  const missing = state => rows(() => ({state}));
  try {
    const device = Object.hasOwn(devices, id) ? devices[id] : null;
    if (device == null) return missing('device-missing');
    if (device.id !== id || device.driverId !== driverId) return missing('identity-changed');
    try {
      const online = device.available;
      if (typeof online === 'boolean') available = online;
    } catch { /* unknown availability */ }
    try {
      const list = device.capabilities;
      const keys = Array.isArray(list) ? Array.from(list) : null;
      if (keys?.every(k => typeof k === 'string' && k.length)) declared = new Set(keys);
    } catch { /* unknown declaration */ }
    const values = device.capabilitiesObj;
    if (values == null) return missing('capabilities-missing');
    map = mapShape(values);
    if (map === 'unknown') return missing('invalid-capabilities');
    return rows(cap => counter(values, cap));
  } catch { return missing('read-error'); }
}

// Compare only shape for other baseline-populated devices in the same
// response. Never access their individual entries, issue I/O or emit IDs.
function comparisonGroups(baseline, bindings) {
  const groups = {sameApp:[], otherApps:[]};
  const tracked = new Set(bindings.map(ref => ref.id));
  for (const id of Object.keys(baseline)) {
    if (!id || tracked.has(id)) continue;
    try {
      const d = baseline[id];
      const driverId = d?.driverId;
      if (d?.id !== id || typeof driverId !== 'string' || !/^homey:app:[^:]+:.+$/.test(driverId)) continue;
      if (mapShape(d.capabilitiesObj) !== 'populated') continue;
      const group = driverId.startsWith(appPrefix) ? groups.sameApp : groups.otherApps;
      group.push({id, driverId});
    } catch { /* ineligible peer */ }
  }
  return groups;
}

function groupShape(devices, group) {
  let shape;
  try {
    for (const {id, driverId} of group) {
      const d = Object.hasOwn(devices, id) ? devices[id] : null;
      if (d?.id !== id || d.driverId !== driverId) return 'unknown';
      const next = mapShape(d.capabilitiesObj);
      if (next === 'unknown') return 'unknown';
      shape = shape && shape !== next ? 'mixed' : next;
    }
  } catch { return 'unknown'; }
  return shape || 'unknown';
}

function createStartupProbe(baseline) {
  const entries = Object.entries(baseline);
  const bindings = roles.map(([role, ...caps]) => {
    const driverId = appPrefix + role;
    const matches = entries.filter(([, d]) => d?.driverId === driverId);
    if (matches.length !== 1) throw Error('ambiguous or missing baseline role');
    const [id, device] = matches[0];
    if (!id || device.id !== id) throw Error('baseline identity');
    return {id, driverId, caps};
  });
  const observe = devices => bindings.flatMap(ref => inspect(devices, ref));
  const initial = observe(baseline).map(e => e.value);
  if (initial.includes(null)) throw Error('incomplete baseline');
  const groups = comparisonGroups(baseline, bindings);
  function read(devices, at) {
    if (!Number.isSafeInteger(at) || at <= 0) throw Error('clock');
    if (!devices || typeof devices !== 'object' || Array.isArray(devices)) {
      return {at, counters:null, readFailed:true};
    }
    const samples = observe(devices);
    const row = {at, counters:samples.map(e => e.value), states:samples.map(e => e.state),
      available:samples.map(e => e.available), maps:samples.map(e => e.map),
      declared:samples.map(e => e.declared)};
    if (samples.every(e => e.state === 'counter-missing' && e.map === 'empty'
        && e.available === false && e.declared === true)) {
      row.scope = {sameApp:groupShape(devices, groups.sameApp),
        otherApps:groupShape(devices, groups.otherApps)};
    }
    return row;
  }
  return {initial, read};
}

// Public driver roles only. Keep the same binding order as the probe, without
// exporting device IDs, individual field values or a mutable role list.
function startupReadiness(row) {
  let i = 0;
  const ready = {};
  for (const [name, ...caps] of roles) {
    const first = i;
    i += caps.length;
    ready[name] = caps.every((_, n) => {
      const k = first + n;
      return row.available?.[k] === true && row.declared?.[k] === true && row.maps?.[k] === 'populated'
        && row.states?.[k] === 'present' && Number.isFinite(row.counters?.[k]) && row.counters[k] >= 0;
    });
  }
  return ready;
}

module.exports = { createStartupProbe, startupReadiness };
