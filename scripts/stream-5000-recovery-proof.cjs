'use strict';

// Offline rehearsal only. Native observations are supplied by the test, and
// independent power comes from a scripted battery meter, never the ideal peer.
// Matching labels in a fixture cannot establish independence on real hardware.
const { binding } = require('./stream-5000-study-journal.cjs');

const validLabel = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

// A native return for a changed member set is a different system, even
// when the group and main identifiers still match.
function membership(ids) {
  if (!Array.isArray(ids) || ![...ids].every(validLabel)) return null;
  return JSON.stringify([...ids].sort());
}

function baseline(s) {
  const n = s.nativeEvidence;
  const pin = binding(s)?.pin;
  const members = membership(s.members);
  if (!pin || !members || membership(n?.members) !== members || s.scriptedMeter !== true || !n || n.source !== 'native' || n.group !== s.group
    || n.main !== s.main || !validLabel(n.id) || !validLabel(n.ownershipEpoch) || !validLabel(n.mode) || !validLabel(n.tasks)
    || [s.main, ...s.members, s.meterId].some(id => id.toUpperCase() === n.id.toUpperCase())
    || n.owner !== 'ecoflow' || n.stopAvailable !== true || n.independentAccess !== true
    || !Number.isInteger(n.reserve) || n.reserve < 0 || n.reserve > 100 || n.reserve !== s.values.reserve
    || !Number.isSafeInteger(n.at) || n.at < s.at || n.at > s.last || s.measuredAt > s.last) return null;
  // Pin immutable values, never the caller's mutable object.
  return Object.freeze({ pin, members, main:s.main, group:s.group, meter:s.meterId,
    ownershipEpoch:n.ownershipEpoch, id:n.id, mode:n.mode, tasks:n.tasks, reserve:n.reserve });
}

// Caller has already checked the ownership, independent and plant power, stop,
// timing and conflict guards. The first sample never discharges the claim.
function observe(expected, previous, s) {
  const current = baseline(s);
  // The native ownership interval must be new and stable across both
  // observations. An intervening takeover invalidates the first witness.
  if (!current || current.ownershipEpoch === expected.ownershipEpoch
    || (previous && current.ownershipEpoch !== previous.ownershipEpoch)
    || !['pin','id','mode','tasks','reserve'].every(k => current[k] === expected[k])) return null;
  const native = s.nativeEvidence.at;
  const first = Math.min(s.measuredAt, s.batteryAt);
  if (native < s.restoredAt || first < native || (previous && native - previous.last < 500)) return null;
  return { ownershipEpoch:current.ownershipEpoch, last:Math.max(s.measuredAt, s.batteryAt), complete:!!previous };
}

// Separate operator evidence path for an uncertain stop. No peer read,
// synthetic echo, callback, retry or journal access. These fields are
// requirements for a rehearsal, not a claim about available native APIs.
function audit(expected, after, now, rows) {
  if (!expected || !Number.isSafeInteger(after) || !Number.isSafeInteger(now)
    || now <= after || !Array.isArray(rows) || rows.length !== 2) return false;
  let prior;
  for (const row of rows) {
    const n = row?.native;
    const m = row?.meter;
    if (!n || !m || n.source !== 'native' || n.independentAccess !== true || n.stopAvailable !== true
      || n.stopConfirmed !== true || n.owner !== 'ecoflow' || n.id !== expected.id
      || membership(n.members) !== expected.members || n.group !== expected.group || n.main !== expected.main || n.mode !== expected.mode
      || n.reserve !== expected.reserve || n.tasks !== expected.tasks
      || !validLabel(n.ownershipEpoch) || n.ownershipEpoch === expected.ownershipEpoch
      || row.point !== 0 || row.target !== 0 || m.kind !== 'battery' || m.id !== expected.meter
      || m.group !== expected.group || m.watts !== 0 || m.independentAccess !== true
      || !Number.isSafeInteger(n.at) || !Number.isSafeInteger(m.at) || n.at <= after
      || m.at < n.at || m.at > now || now - n.at >= 5000
      || (prior && (n.at - prior.at < 500 || n.ownershipEpoch !== prior.epoch))) return false;
    prior = { at:m.at, epoch:n.ownershipEpoch };
  }
  return true;
}

module.exports = { baseline, observe, audit };
