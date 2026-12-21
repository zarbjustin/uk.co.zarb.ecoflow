'use strict';

/**
 * Offline state model for a future supervised study. Pure, no transport, no
 * register map and no device identifiers. Deliberately excluded from the app.
 * A release means stop the simulation and verify restoration independently.
 */
const valid = (n, lo, hi) => Number.isFinite(n) && n >= lo && n <= hi;
const hold = reason => ({ state: 'review', reason });
const current = (t, now, ttl) => valid(t, 1, now) && now - t < ttl;
function replay(previous, sample, intent, now) {
  if (previous?.state === 'review') return previous;
  if (!sample || !intent || !Number.isSafeInteger(now)
    || !current(sample.time, now, 15000) || !current(sample.heartbeat, now, 60000)
    || !current(intent.at, now, 60000) || !valid(intent.until, now + 1, intent.at + 60000)) return hold('expired');
  if (!['ES21', 'ES22'].includes(sample.model) || sample.verifiedMain !== true
    || sample.signedConventionVerified !== true || sample.supervised !== true
    || sample.gridConnected !== true || sample.otherWriter !== false || sample.fault !== false
    || !sample.owner || !sample.session || sample.owner !== intent.owner
    || sample.session !== intent.session || sample.permission !== 'simulated-control') return hold('ownership');
  if (previous && (previous.session !== sample.session || previous.owner !== sample.owner
    || previous.model !== sample.model || previous.at > now || now >= previous.deadline
    || sample.time <= previous.sampleAt || intent.at < previous.intentAt)) return hold('discontinuity');
  const { chargeW, dischargeW, soc, reserve, ceiling } = sample;
  if (!valid(reserve, 0, 100) || !valid(ceiling, reserve, 100) || !valid(soc, 0, 100)
    || !valid(chargeW, 0, 100000) || !valid(dischargeW, 0, 100000)) return hold('limits');
  // Never equate zero, hold, auto and relinquishing ownership.
  if (intent.mode === 'auto' || intent.mode === 'stop') return hold('verify-native-restoration');
  if (intent.mode === 'hold' || intent.watts === 0) return hold('zero-semantics-unverified');
  const target = intent.watts;
  if (!Number.isInteger(target) || !valid(target, -dischargeW, chargeW)
    || (target < 0 && (intent.mode !== 'discharge' || soc <= reserve))
    || (target > 0 && (intent.mode !== 'charge' || soc >= ceiling))) return hold('out-of-range');
  if (intent.stopAt != null && (target < 0 || !valid(intent.stopAt, reserve, ceiling)
    || soc >= intent.stopAt)) return hold('target-limit');
  if (previous && (previous.watts !== target || previous.stopAt !== intent.stopAt
    || sample.echo !== target || sample.observedDirection !== intent.mode)) return hold('verify-before-continuing');
  return { state: previous ? 'observed' : 'awaiting-evidence', watts: target, stopAt: intent.stopAt,
    at: now, sampleAt: sample.time, intentAt: intent.at, owner: sample.owner, session: sample.session,
    model: sample.model, deadline: Math.min(sample.time + 15000, sample.heartbeat + 60000, intent.until) };
}
module.exports = { replay };
