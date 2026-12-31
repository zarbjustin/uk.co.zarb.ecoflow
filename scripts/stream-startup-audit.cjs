'use strict';

// Offline review of one installation. Accept the private probe's ordered slots;
// return only counts, relative times and interval differences. No SDK writes.
const { startup } = require('./stream-reliability.cjs');
const { counterLayout } = require('./stream-startup-probe.cjs');

const valid = n => Number.isFinite(n) && n >= 0;
const full = row => row?.counters?.length === 8 && Array.from(row.counters).every(valid);

// A total can return well before the first new interval is credited. Compare
// with the last complete poll, since the pre-dispatch totals can be older.
function reviewStartup(initial, rows) {
  const audit = startup(initial, rows);
  const layout = counterLayout();
  const episodes = [];
  const highs = [...initial];
  let lastComplete, reference, priorHighs, episode, start;
  for (const row of rows) {
    const complete = full(row);
    if (!complete && (!episode || episode.allReturnedMs !== null)) {
      start = row.at;
      reference = lastComplete ?? initial;
      priorHighs = [...highs];
      episode = {
        comparison: lastComplete ? 'previous_poll' : 'baseline_only',
        blankPolls: 0, failedPolls: 0, partialPolls: 0,
        same: 0, higher: 0, lower: 0, unknown: 8, allReturnedMs: null,
        firstIncreaseMs: Object.fromEntries(layout.map(([role]) => [role, null])),
      };
      episodes.push(episode);
    }
    if (complete) lastComplete = row.counters;
    row.counters?.forEach((value, i) => {
      if (valid(value) && value > highs[i]) highs[i] = value;
    });
    if (!episode) continue;
    if (episode.allReturnedMs === null) {
      if (!row.counters) episode.failedPolls++;
      else if (!Array.from(row.counters).some(valid)) episode.blankPolls++;
      else if (!complete) episode.partialPolls++;
      if (complete) {
        episode.allReturnedMs = row.at - start;
        for (let i = 0; i < 8; i++) {
          const delta = row.counters[i] - reference[i];
          episode[delta > 0 ? 'higher' : delta < 0 ? 'lower' : 'same']++;
          episode.unknown--;
        }
      }
    }
    // A missing partner does not hide a rise. A rebound from a decrease is
    // never counted as a rise until the highest pre-gap total is passed.
    for (const [role, indexes] of layout) {
      if (indexes.some(i => highs[i] > priorHighs[i])) {
        episode.firstIncreaseMs[role] ??= row.at - start;
      }
    }
  }
  return { status: audit.status, drops: audit.drops, episodes };
}

const minute = 60000;

// Compare time-aligned one-minute Insights buckets for a single active
// direction. No interpolation of missing buckets, zero filling or correction.
// Energy and power come from Homey. The latter can itself be stale or averaged.
function reviewInterval(power, energy, opposite, expectedSign) {
  if (expectedSign !== 1 && expectedSign !== -1) return { reason: 'direction' };
  const streams = [power, energy, opposite];
  const n = power?.values?.length;
  if (!Number.isInteger(n) || n < 3 || n > 61 || streams.some(series =>
    series?.step !== minute || !Array.isArray(series.values) || series.values.length !== n)) {
    return { reason: 'coverage' };
  }
  let priorTime, sum = 0, min = Infinity, max = 0;
  for (let i = 0; i < n; i++) {
    const [w, k, other] = streams.map(s => s.values[i]);
    const t = typeof w?.t === 'string' ? Date.parse(w.t) : NaN;
    if (!Number.isSafeInteger(t) || t <= 0 || new Date(t).toISOString() !== w.t
      || k?.t !== w.t || other?.t !== w.t || (i && t - priorTime !== minute)) return { reason: 'alignment' };
    priorTime = t;
    if (!Number.isFinite(w.v) || !valid(k.v) || !valid(other.v)) return { reason: 'missing' };
    if (i && (k.v < energy.values[i-1].v || other.v < opposite.values[i-1].v)) return { reason: 'decrease' };
    if (other.v !== opposite.values[0].v || Math.sign(w.v) !== expectedSign) return { reason: 'direction' };
    const magnitude = Math.abs(w.v);
    min = Math.min(min, magnitude);
    max = Math.max(max, magnitude);
    sum += magnitude * (i === 0 || i === n-1 ? 0.5 : 1);
  }
  const delta = (energy.values[n-1].v - energy.values[0].v) * 1000;
  const discrepancy = delta - sum / 60;
  if (!Number.isFinite(discrepancy)) return { reason: 'range' };
  return { reason: 'estimate_only', minutes: n-1, differenceWh: Math.round(discrepancy),
    spreadPercent: Math.round((max - min) / max * 1000) / 10 };
}

// Separately compare two meters on the same incoming supply during import.
// The second meter may only provide a net total. Exclude flat or reversed
// peer intervals and require positive watts on both devices throughout.
// A difference cannot establish which instrument is more accurate.
function compareImports({ power, imported, exported, peerPower, peerTotal, sameIncomer }) {
  if (sameIncomer !== true) return { reason: 'scope' };
  const primary = reviewInterval(power, imported, exported, 1);
  if (primary.reason !== 'estimate_only') return primary;
  const n = power.values.length;
  if ([peerPower, peerTotal].some(s => s?.step !== minute
    || !Array.isArray(s.values) || s.values.length !== n)) return { reason: 'coverage' };
  for (let i = 0; i < n; i++) {
    const watts = peerPower.values[i];
    const total = peerTotal.values[i];
    if (watts?.t !== power.values[i].t || total?.t !== watts.t) return { reason: 'alignment' };
    if (!Number.isFinite(watts.v) || !valid(total.v)) return { reason: 'missing' };
    if (watts.v <= 0 || (i && total.v <= peerTotal.values[i-1].v)) return { reason: 'peer_unusable' };
  }
  const change = series => series.values[n-1].v - series.values[0].v;
  const ref = change(peerTotal);
  const differenceKWh = change(imported) - ref;
  const differenceWh = Math.round(differenceKWh * 1000);
  const differencePercent = Math.round(differenceKWh / ref * 10000) / 100;
  if (![differenceWh, differencePercent].every(Number.isFinite)) return { reason: 'range' };
  return { reason: 'comparison_only', minutes: n-1, differenceWh, differencePercent };
}

module.exports = { reviewStartup, reviewInterval, compareImports };
