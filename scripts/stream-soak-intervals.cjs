'use strict';

// Private endpoint values stay with the running observer. Export counts only.
// Counter movement describes a sampled interval, never the configured mode.
const { DUAL_CT_LIVE_INTERVAL_MS } = require('../.homeybuild/lib/dualCtLiveDelivery');
const { checkedIntervalCoverage } = require('../.homeybuild/lib/dualCtIntervalCoverage');
const { counterLayout } = require('./stream-startup-probe.cjs');
const { safeWire, wirePhases } = require('../.homeybuild/lib/recoveryTiming');
const { widgetSummary } = require('../.homeybuild/lib/streamReliability');
const valid = n => Number.isSafeInteger(n) && n >= 0;
const numeric = n => Number.isFinite(n) && n >= 0;

function delta(a,b,keys) {
  const result = {};
  for (const k of keys) {
    if (!valid(a?.[k]) || !valid(b?.[k]) || b[k] < a[k]) return null;
    result[k] = b[k]-a[k];
  }
  return result;
}
function accumulate(totals, row) {
  for (const [key,n] of Object.entries(row)) {
    const sum = (totals[key] ?? 0) + n;
    if (!valid(sum)) throw Error('Invalid interval count');
    totals[key] = sum;
  }
}
function wireChanges(a,b) {
  const first = safeWire(a);
  const last = safeWire(b);
  if (!first || !last) return;
  const phases = {};
  for (const name of wirePhases) phases[name] = delta(first[name],last[name],Object.keys(first[name]));
  return safeWire(phases);
}

// Compare the committed receipt boundaries, not the sampling timestamps.
// Open tails are pending evidence, never energy or inferred downtime.
function accountingStudy() {
  const keys = ['anchors','intervals','spanMs','coveredMs','uncoveredMs','deliveryGaps',
    'socketChanges','sequenceResets','clockBreaks','backpressure'];
  const totals = Object.fromEntries(keys.map(k => [k,0]));
  Object.assign(totals,{ compared:0, unverified:0, seriesChanges:0, pendingOnly:0, tailMs:null });
  let priorObserved = false;
  function observe(current, previous, elapsed, baseline) {
    const continuing = priorObserved;
    priorObserved = false;
    const b = checkedIntervalCoverage(current);
    const a = checkedIntervalCoverage(previous);
    totals.tailMs = b?.tailMs ?? null;
    if (baseline) return;
    if (!a || !b || a.series !== b.series) {
      if (a && b) totals.seriesChanges++;
      totals.unverified++;
      return;
    }
    const d = delta(a,b,keys);
    // Never absorb an open gap from before the beginning of a run or
    // validate elapsed time using two snapshots from the same frozen read.
    if (!d || d.clockBreaks || b.longestGapMs < a.longestGapMs
      || d.spanMs !== d.coveredMs + d.uncoveredMs
      || d.coveredMs < d.intervals || d.coveredMs > (DUAL_CT_LIVE_INTERVAL_MS - 1) * d.intervals
      || (!d.anchors && d.uncoveredMs) || d.uncoveredMs > d.anchors * b.longestGapMs
      || (b.longestGapMs > a.longestGapMs && d.uncoveredMs < b.longestGapMs)
      || Math.abs(d.spanMs + b.tailMs - a.tailMs - elapsed) > 10000
      || (a.tailMs >= DUAL_CT_LIVE_INTERVAL_MS && !continuing)) {
      totals.unverified++;
      return;
    }
    accumulate(totals,{ ...d, compared:1, pendingOnly:Number(!d.spanMs) });
    priorObserved = true;
  }
  return {
    observe,
    report() {
      return { ...totals, closedCoveragePercent:totals.spanMs ? 100 * totals.coveredMs / totals.spanMs : null };
    },
  };
}

function intervalStudy(start) {
  const layout = counterLayout();
  const accounting = accountingStudy();
  const floor = Array(8).fill(null);
  const energy = Object.fromEntries(layout.map(([id])=>[id,{
    rising:0,flat:0,belowFloor:0,unverified:0,risingWithRecentPower:0,
  }]));
  const activity = Object.fromEntries(['chargeOnly','dischargeOnly','mixed','flat','unknown'].map(k=>
    [k,{intervals:0,attempts:0,timeouts:0}]));
  const diagram = { intervals:0 };
  const fallbackSoc = { applied:0,notApplied:0,unknown:0 };
  const wire = { intervals:0 };
  const reconnect = { intervals:0,pendingSamples:0 };
  const generation = { solarUnavailableRecent:0,solarListenerAbsent:0,solarUnavailableNoRecent:0,
    solarUnavailableUnknown:0,microWaiting:0,microGenerating:0,microExpired:0 };
  let previous;

  function observe(sample, batteryContinuous, ctContinuous, accepted) {
    const old = previous;
    previous = undefined;
    const point = sample.coverage;
    const qualified = !sample.readFailed && sample.definitionsMatch === true && sample.checkpointFailures === 0
      && sample.sameGroup !== false && (sample.at-start)%60000 <= 10000;
    const adjacent = qualified && old && Math.abs(sample.at-old.at-60000) <= 10000;
    const continuous = adjacent && ctContinuous && old.point.ct.clockBreaks === point.ct.clockBreaks;
    accounting.observe(qualified ? point.ctIntervals : null, continuous ? old.point.ctIntervals : null,
      continuous ? sample.at-old.at : null, sample.at === start);
    const counters = qualified && Array.isArray(sample.counters) && sample.counters.length === floor.length
      ? Array.from(sample.counters) : [];
    const good = Array.from(floor, (value,i)=> numeric(counters[i]) && (value === null || counters[i] >= value));
    let mode = 'unknown';
    for (const [name,indices] of layout) {
      const stat = energy[name];
      if (sample.at === start) continue;
      if (indices.some(i=>numeric(counters[i]) && !good[i])) stat.belowFloor++;
      else if (!adjacent || !indices.every(i=>good[i] && old.good[i])) stat.unverified++;
      else {
        const up = indices.map(i=>counters[i] > old.counters[i]);
        if (up.some(Boolean)) {
          stat.rising++;
          if (point.recentPower?.[name] === true) stat.risingWithRecentPower++;
        } else stat.flat++;
        if (name === 'stream_5000_system') {
          mode = up[0] ? up[1] ? 'mixed' : 'chargeOnly' : up[1] ? 'dischargeOnly' : 'flat';
        }
      }
    }
    if (accepted) accumulate(activity[mode],{intervals:1,...accepted});
    if (!qualified) return;
    for (let i=0;i<floor.length;i++) if (good[i]) floor[i] = counters[i];
    previous = { at:sample.at,point,counters,good };
    if (sample.local === false && sample.cloud === true) {
      fallbackSoc[point.appliedSoc === true ? 'applied' : point.appliedSoc === false ? 'notApplied' : 'unknown']++;
    }
    if (sample.solarAvailable === false) {
      const recent = point.recentPower?.stream_5000_solar;
      if (point.solarListener === false) generation.solarListenerAbsent++;
      else if (recent === true) generation.solarUnavailableRecent++;
      else if (recent === false) generation.solarUnavailableNoRecent++;
      else generation.solarUnavailableUnknown++;
    }
    if (point.generation === 'waiting') generation.microWaiting++;
    if (point.generation === 'generating') generation.microGenerating++;
    if (['expired_after_zero','expired_after_generation'].includes(point.generation)) generation.microExpired++;
    if (point.reconnect?.pending === true) reconnect.pendingSamples++;
    if (!adjacent) return;
    if (batteryContinuous) {
      const a = widgetSummary(old.point.diagram);
      const b = widgetSummary(point.diagram);
      const counts = a && b && widgetSummary(delta(a,b,Object.keys(a)));
      if (counts) accumulate(diagram,{intervals:1,...counts});
      const phases = accepted && wireChanges(old.point.recovery?.wire,point.recovery?.wire);
      if (phases) {
        wire.intervals++;
        for (const name of wirePhases) accumulate(wire[name] ??= {},phases[name]);
      }
    }
    if (continuous) {
      const a = old.point.reconnect;
      const b = point.reconnect;
      const d = delta(a,b,['started','direct','relay','interrupted','repeated','elapsedMs']);
      if (d && typeof a.pending === 'boolean' && typeof b.pending === 'boolean'
          && d.started + Number(a.pending) === d.direct + d.relay + d.interrupted + Number(b.pending)
          && (d.direct + d.relay > 0 || !d.elapsedMs)) accumulate(reconnect,{intervals:1,...d});
    }
  }
  return { observe,report:()=>({accounting:accounting.report(),activity,energy,diagram,fallbackSoc,wire,reconnect,generation}) };
}
module.exports = { intervalStudy, accountingStudy };
