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

function inspect(devices, {id, driverId, cap}) {
  let available = null;
  let state = 'device-missing';
  let value = null;
  try {
    const device = devices[id];
    if (device == null) return {state, value, available};
    if (device.id !== id || device.driverId !== driverId) return {state:'identity-changed', value, available};
    const online = device.available;
    available = typeof online === 'boolean' ? online : null;
    const caps = device.capabilitiesObj;
    if (caps == null || typeof caps !== 'object') state = 'capabilities-missing';
    else if (!Object.hasOwn(caps, cap)) state = 'counter-missing';
    else {
      const entry = caps[cap];
      if (entry == null || typeof entry !== 'object') state = 'invalid-counter';
      else {
        const n = entry.value;
        if (n === undefined) state = 'value-missing';
        else if (n === null) state = 'null';
        else if (!Number.isFinite(n) || n < 0) state = 'invalid-value';
        else { state = 'present'; value = n; }
      }
    }
  } catch { state = 'read-error'; }
  return {state, value, available};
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
      available:entries.map(e => e.available)};
  }
  const initial = bindings.map(ref => inspect(baseline, ref).value);
  if (initial.includes(null)) throw Error('incomplete baseline');
  return {initial, read};
}

module.exports = { createStartupProbe };
