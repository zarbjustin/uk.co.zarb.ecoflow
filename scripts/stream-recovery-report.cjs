'use strict';

// Offline evidence only. One failure cluster is a run of adjacent, verified
// observation minutes containing timeouts, not a claim of continuous downtime.
const { checkedTiming, recoverySummary, timingDistribution } = require('../.homeybuild/lib/recoveryTiming');

const timings = ['opening', 'main', 'closing', 'power', 'soc'];
const categories = ['timeouts', 'powerFallback', 'socFallback', 'missingPower'];
const attempts = r => r.healthy + r.powerMissingOnly + r.socMissingOnly + r.bothMissing;
const valid = n => Number.isSafeInteger(n) && n >= 0;
function scoped(sample, start) {
  if (!sample || sample.readFailed === true || sample.definitionsMatch !== true || sample.sameGroup === false
      || (sample.at - start) % 60000 > 10000 || sample.checkpointFailures !== 0) return undefined;
  const data = recoverySummary({ getLocalRecovery: () => sample.coverage?.recovery });
  const health = sample.coverage?.battery;
  if (!data || !health || data.power.total !== health.powerReturns || data.soc.total !== health.socReturns
      || data.timeouts.opening !== health.timeoutOpening || data.timeouts.main !== health.timeoutMain
      || data.timeouts.closing !== health.timeoutClosing) return undefined;
  return { data, health, at: sample.at };
}

// Use per-bin deltas. Session maxima and session percentiles cannot be
// subtracted. Never merge an interval spanning a missing endpoint or reset.
function recoveryStudy(start, cutAt) {
  if (cutAt !== undefined && (!valid(cutAt) || cutAt <= start || cutAt > start + 2880 * 60000)) {
    throw Error('Invalid observation boundary');
  }
  const bands = { before:{attempts:0,timeouts:0}, across:{attempts:0,timeouts:0}, after:{attempts:0,timeouts:0} };
  let totalAttempts = 0;
  let previous;
  let totals;
  let observed = 0;
  let excluded = 0;
  let streak = 0;
  const clusters = { starts: 0, minutes: 0, longestMinutes: 0, repeatedInMinute: 0 };
  function observe(sample, consecutive) {
    const before = previous;
    previous = scoped(sample, start);
    if (sample.at === start) return;
    const reject = () => { excluded++; streak = 0; };
    if (!before || !previous || !consecutive || previous.health.clockBreaks !== before.health.clockBreaks
        || Math.abs(previous.at - before.at - 60000) > 10000 || attempts(previous.health) <= attempts(before.health)) return reject();
    const next = {};
    for (const name of [...timings, ...categories]) {
      const histogram = timings.includes(name);
      const old = histogram ? before.data[name].bins : before.data[name];
      const current = histogram ? previous.data[name].bins : previous.data[name];
      const values = histogram ? [] : {};
      for (const k of Object.keys(old)) {
        const delta = current[k] - old[k];
        const total = (totals?.[name][k] ?? 0) + delta;
        if (!valid(delta) || !valid(total)) return reject();
        values[k] = total;
      }
      next[name] = values;
    }
    if (timings.some(name => !timingDistribution(next[name]))) return reject();
    const n = previous.health.timeoutFailures - before.health.timeoutFailures;
    // Each endpoint can be coherent while a nested counter increases
    // without a matching event in this particular observation interval.
    const delta = key => previous.data.timeouts[key] - before.data.timeouts[key];
    const stages = ['opening', 'main', 'closing'];
    const attributed = stages.reduce((sum, stage) => sum + delta(stage), 0);
    const count = attempts(previous.health) - attempts(before.health);
    if (!valid(attempts(previous.health)) || !valid(totalAttempts + count) || n !== attributed || n > count
        || delta('sharedDeadline') > n || delta('budgetUsedBeforeMain') > delta('main')
        || delta('mainUnderHalfBudget') > delta('budgetUsedBeforeMain') || delta('closingUnderSecond') > delta('closing')
        || stages.some(k => delta(k) > previous.data[k].total - before.data[k].total)) return reject();
    totalAttempts += count;
    // A wall-clock boundary is not a battery mode. Never assign an
    // interval crossing the cut to either side without individual times.
    if (cutAt !== undefined) {
      const band = previous.at < cutAt ? bands.before : before.at >= cutAt ? bands.after : bands.across;
      band.attempts += count;
      band.timeouts += n;
    }
    if (n > 0) {
      if (!streak) clusters.starts++;
      clusters.minutes++;
      if (n > 1) clusters.repeatedInMinute++;
      clusters.longestMinutes = Math.max(clusters.longestMinutes, ++streak);
    } else streak = 0;
    totals = next;
    observed++;
    return { attempts: count, timeouts: n };
  }
  function report() {
    const distributions = {};
    if (totals) {
      for (const name of timings) {
        const { total, p50, p95 } = timingDistribution(totals[name]);
        distributions[name] = { total, p50UpperMs: p50, p95UpperMs: p95 };
      }
      for (const name of categories) distributions[name] = { ...totals[name] };
    }
    const clockBands = cutAt === undefined ? {} : { clockBands: {
      before:{...bands.before}, across:{...bands.across}, after:{...bands.after},
    } };
    return { observed, excluded, totalAttempts, ...clockBands, clusters: { ...clusters }, ...distributions };
  }
  return { observe, report };
}

// Count meter gaps independently, including minutes when the battery is missing.
function meterRecoveryStudy(start) {
  let previous, bins;
  let observed = 0;
  function observe(sample, consecutive) {
    const before = previous;
    previous = undefined;
    if (sample.readFailed === true || sample.definitionsMatch !== true || sample.tileAgrees !== true
        || (sample.at - start) % 60000 > 10000) return;
    const data = checkedTiming(sample.coverage?.ctRecovery);
    const ct = sample.coverage?.ct;
    if (!data || !ct || data.total !== ct.recoveries || (data.maximum ?? 0) !== ct.longestRecoveryMs) return;
    previous = { data, ct, at: sample.at };
    if (!before || !consecutive || Math.abs(sample.at - before.at - 60000) > 10000
        || ['clockBreaks','unresolvedGaps','unknown','unverified'].some(k => ct[k] !== before.ct[k])
        || !['direct','relay','unavailable','no_watts'].some(k => ct[k] > before.ct[k])) return;
    const delta = data.bins.map((n,i) => n - before.data.bins[i]);
    if (!delta.every(valid)) return;
    const next = delta.map((n,i) => n + (bins?.[i] ?? 0));
    if (!timingDistribution(next)) return;
    bins = next;
    observed++;
  }
  function report() {
    if (!bins) return { observed };
    const { total, p50, p95 } = timingDistribution(bins);
    return { observed, total, p50UpperMs: p50, p95UpperMs: p95 };
  }
  return { observe, report };
}

module.exports = { recoveryStudy, meterRecoveryStudy };
