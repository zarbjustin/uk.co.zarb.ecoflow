'use strict';

// Offline, one system and one uninterrupted session per study. Consume only
// projected samples with relative receipt times. No household identifiers.
const { idleBandW, pairWindowMs, pairIssue } = require('../.homeybuild/lib/stream5000PairDiagnostics');
const { SYSTEM_POWER_SANITY_MAX_W } = require('../.homeybuild/lib/streamAc5000Mapping');

function series(rows) {
  // A malformed clock cannot be placed on either side of a sample. Reject the
  // batch. Invalid values at known times remain barriers, never skip over them.
  if (!Array.isArray(rows)) throw Error('missing-series');
  const samples = new Map();
  let repeats = 0;
  for (const row of rows) {
    const { at, watts, uncertaintyMs = 0, epoch } = row || {};
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(uncertaintyMs)
      || uncertaintyMs < 0 || at <= uncertaintyMs) throw Error('invalid-clock');
    const prior = samples.get(at);
    if (prior) {
      repeats++;
      if (watts !== prior.watts || epoch !== prior.epoch || at - uncertaintyMs !== prior.start) prior.valid = false;
      prior.start = Math.min(prior.start, at - uncertaintyMs);
    } else {
      const valid = Number.isSafeInteger(epoch) && epoch >= 0 && Number.isFinite(watts)
        && Math.abs(watts) <= SYSTEM_POWER_SANITY_MAX_W;
      samples.set(at, { at, start: at - uncertaintyMs, watts, epoch, valid });
    }
  }
  const sorted = [...samples.values()].sort((a,b) => a.at - b.at);
  // Overlapping remote receipt intervals make order ambiguous. Mark every
  // affected endpoint, including a wide late interval spanning several rows.
  let earliest = Infinity;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const r = sorted[i];
    r.overlap = earliest <= r.at || (i > 0 && sorted[i-1].at >= r.start);
    earliest = Math.min(earliest, r.start);
  }
  return { sorted, repeats };
}

function summarizeAccuracy({ local, remote, scope, reference, expectedEpoch }) {
  if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0) throw Error('invalid-scope');
  if (scope !== 'linked-system' || !['homey-applied','developer-report'].includes(reference)) throw Error('unknown-source');
  const a = series(local), b = series(remote);
  const used = new Set(), rejected = {};
  const bucket = () => ({ count: 0, minW: null, maxW: null, meanW: null, maxGapMs: null });
  const charge = bucket(), discharge = bucket();
  const observed = { charge: 0, discharge: 0, nearIdle: 0 };
  const direction = w => Math.abs(w) <= idleBandW ? 0 : Math.sign(w);
  // Matching nearest neighbours alone can hide a transition in the
  // comparison window. Track the last barrier of each kind in one pass.
  // Only non-overlapping local intervals reach this check, in time order.
  let next = 0, changed = 0, invalid = 0, otherScope = 0, ambiguous = 0;
  function windowIssue(r) {
    while (next < b.sorted.length && b.sorted[next].at - r.start < pairWindowMs) {
      const v = b.sorted[next];
      if (!v.valid) invalid = v.at;
      if (v.epoch !== expectedEpoch) otherScope = v.at;
      if (v.overlap) ambiguous = v.at;
      // A transition is relevant only while BOTH endpoints are in range.
      if (next && v.watts !== b.sorted[next-1].watts) changed = b.sorted[next-1].at;
      next++;
    }
    const cutoff = Math.max(0, r.at - pairWindowMs);
    if (invalid > cutoff) return 'invalidRemote';
    if (otherScope > cutoff) return 'scopeChanged';
    if (ambiguous > cutoff) return 'ambiguous';
    if (changed > cutoff) return 'changed';
    return null;
  }
  let cursor = 0;
  function match(r) {
    while (cursor < b.sorted.length && b.sorted[cursor].at < r.at) cursor++;
    const before = b.sorted[cursor-1], after = b.sorted[cursor];
    if (!r.valid) return 'invalidLocal';
    if (r.epoch !== expectedEpoch) return 'scopeChanged';
    if (!before || !after) return 'unbracketed';
    if (!before.valid || !after.valid) return 'invalidRemote';
    if (before.epoch !== r.epoch || after.epoch !== r.epoch) return 'scopeChanged';
    if (r.overlap || before.overlap || after.overlap || before.at >= r.start || after.start <= r.at) return 'ambiguous';
    const gap = Math.max(r.at - before.start, after.at - r.start);
    if (gap >= pairWindowMs) return 'timing';
    if (before.watts !== after.watts) return 'changed';
    const issue = windowIssue(r);
    if (issue) return issue;
    if (used.has(before) || used.has(after)) return 'reused';
    const sign = direction(r.watts), other = direction(before.watts);
    if (!sign || !other) return 'nearIdle';
    if (sign !== other) return 'opposed';
    used.add(before);
    used.add(after);
    const delta = r.watts - before.watts;
    const bin = sign > 0 ? charge : discharge;
    bin.meanW = ((bin.meanW ?? 0) * bin.count + delta) / (bin.count + 1);
    bin.count++;
    bin.minW = Math.min(bin.minW ?? delta, delta);
    bin.maxW = Math.max(bin.maxW ?? delta, delta);
    bin.maxGapMs = Math.max(bin.maxGapMs ?? 0, gap);
    return null;
  }
  for (const row of a.sorted) {
    if (row.valid && row.epoch === expectedEpoch) {
      const sign = direction(row.watts);
      if (!sign) observed.nearIdle++;
      else if (sign > 0) observed.charge++;
      else observed.discharge++;
    }
    const issue = match(row);
    if (issue) rejected[issue] = (rejected[issue] || 0) + 1;
  }
  return {
    reference, localReceipts: a.sorted.length, remoteReceipts: b.sorted.length,
    repeatedLocal: a.repeats, repeatedRemote: b.repeats, unmatchedRemote: b.sorted.length - used.size,
    observed, charge, discharge, rejected,
  };
}

// Work only from an exported, sanitised projection. Neither fabricate a pair
// across slots nor infer uptime between samples. Pin the expected scope up front.
function summarizeSoak(rows, expectedSlots, expectedEpoch) {
  if (!Number.isSafeInteger(expectedSlots) || expectedSlots <= 0 || expectedSlots > 1000000
    || !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0 || !Array.isArray(rows)) throw Error('invalid-study');
  const slots = new Map();
  for (const row of rows) {
    if (!Number.isSafeInteger(row?.slot) || row.slot < 0 || row.slot >= expectedSlots) throw Error('invalid-slot');
    slots.set(row.slot,slots.has(row.slot) ? null : row);
  }
  const rejected = {};
  let paired = 0, last = 0, localAt = 0, cloudAt = 0;
  function classify(row) {
    if (row === undefined) return 'missed';
    if (row === null) return 'duplicate';
    if (row.epoch !== expectedEpoch) return 'scope';
    const { local, cloud, now } = row;
    if (!Number.isSafeInteger(now) || now <= last) return 'clock';
    last = now;
    if (row.reference !== 'homey-applied') return 'source';
    const issue = pairIssue(local, cloud, now);
    if (issue) return issue;
    if (local.at <= localAt || cloud.at <= cloudAt) return 'repeated';
    localAt = local.at;
    cloudAt = cloud.at;
    return null;
  }
  for (let i=0; i<expectedSlots; i++) {
    const reason = classify(slots.get(i));
    if (reason) rejected[reason] = (rejected[reason] || 0) + 1;
    else paired++;
  }
  return { expectedSlots, paired, rejected };
}

module.exports = { summarizeAccuracy, summarizeSoak };
if (require.main === module) {
  try {
    const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    if (!['soak','accuracy'].includes(input.study)) throw Error('unknown-study');
    const result = input.study === 'soak'
      ? summarizeSoak(input.rows,input.expectedSlots,input.expectedEpoch) : summarizeAccuracy(input);
    console.log(JSON.stringify(result));
  } catch {
    console.error('Invalid comparison projection.');
    process.exitCode = 1;
  }
}
