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

// These two observations are independent of the value. A throwing metadata
// getter must not hide a valid total, or expose an exception or capability name.
function declaration(device, cap) {
  try {
    const list = device.capabilities;
    if (!Array.isArray(list) || !Array.from(list).every(k => typeof k === 'string' && k.length)) return null;
    return list.includes(cap);
  } catch { return null; }
}

function inspect(devices, {id, driverId, cap}) {
  const result = {state:'device-missing', value:null, available:null, map:'unknown', declared:null};
  try {
    if (!Object.hasOwn(devices,id)) return result;
    const device = devices[id];
    if (device == null) return result;
    if (device.id !== id || device.driverId !== driverId) return {...result, state:'identity-changed'};
    result.declared = declaration(device, cap);
    const online = device.available;
    result.available = typeof online === 'boolean' ? online : null;
    const caps = device.capabilitiesObj;
    if (caps == null) result.state = 'capabilities-missing';
    else if (typeof caps !== 'object' || Array.isArray(caps)) result.state = 'invalid-capabilities';
    else if (!Object.hasOwn(caps, cap)) {
      result.state = 'counter-missing';
      result.map = Object.getOwnPropertyNames(caps).length ? 'populated' : 'empty';
    } else {
      result.map = 'populated';
      const entry = caps[cap];
      if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) result.state = 'invalid-counter';
      else {
        const n = entry.value;
        if (n === undefined) result.state = 'value-missing';
        else if (n === null) result.state = 'null';
        else if (!Number.isFinite(n) || n < 0) result.state = 'invalid-value';
        else { result.state = 'present'; result.value = n; }
      }
    }
  } catch { result.state = 'read-error'; }
  return result;
}

function createStartupProbe(baseline) {
  const bindings = roles.flatMap(([role, ...caps]) => {
    const driverId = 'homey:app:uk.co.zarb.ecoflow:' + role;
    const matches = Object.entries(baseline).filter(([, d]) => d?.driverId === driverId);
    if (matches.length !== 1) throw Error('ambiguous or missing baseline role');
    const [id, device] = matches[0];
    if (!id || device.id !== id) throw Error('baseline identity');
    return caps.map(cap => ({id, driverId, cap}));
  });
  function read(devices, at) {
    if (!Number.isSafeInteger(at) || at <= 0) throw Error('clock');
    if (!devices || typeof devices !== 'object' || Array.isArray(devices)) {
      return {at, counters:null, readFailed:true};
    }
    const entries = bindings.map(ref => inspect(devices, ref));
    return {at, counters:entries.map(e => e.value), states:entries.map(e => e.state),
      available:entries.map(e => e.available), maps:entries.map(e => e.map),
      declared:entries.map(e => e.declared)};
  }
  const initial = bindings.map(ref => inspect(baseline, ref).value);
  if (initial.includes(null)) throw Error('incomplete baseline');
  return {initial, read};
}

module.exports = { createStartupProbe };
