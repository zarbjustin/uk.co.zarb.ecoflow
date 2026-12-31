'use strict';
// Pure projections only. No hardware access, network client, timer, persistent store or controls.
const { comparePower, receiptDiagnostics, powerDirection } = require('../.homeybuild/lib/stream5000PairDiagnostics');
const { meterCondition } = require('../.homeybuild/lib/streamReliability');
const { startupReadiness, counterLayout } = require('./stream-startup-probe.cjs');
const { fallbackStudy } = require('./stream-soak-continuity.cjs');
const minute = 60000;
const slots = 2881;
const duration = (slots - 1) * minute;
const clock = n => Number.isSafeInteger(n) && n > 0;
const counter = n => Number.isFinite(n) && n >= 0;
const complete = a => Array.isArray(a) && a.length === 8 && Array.from(a).every(counter);

// Keep a per-counter high-water mark across missing rows. A rebound cannot erase a drop.
function counterAudit(baseline) {
  if (!complete(baseline)) throw Error('baseline');
  const highs = [...baseline];
  const counts = { drops:0, missing:0, missingPolls:0, allMissingPolls:0, longestGapPolls:0 };
  let gap = 0;
  function observe(values, readFailed = false) {
    if (values != null && (!Array.isArray(values) || values.length !== 8)) throw Error('counter shape');
    let missing = 0;
    for (let i=0; i<8; i++) {
      const n = values?.[i];
      if (!counter(n)) missing++;
      else if (n < highs[i]) counts.drops++;
      else highs[i] = n;
    }
    counts.missing += missing;
    if (missing) counts.missingPolls++;
    if (missing === 8 && !readFailed) counts.allMissingPolls++;
    gap = missing ? gap + 1 : 0;
    counts.longestGapPolls = Math.max(counts.longestGapPolls,gap);
  }
  return { counts, observe, interrupt() { gap = 0; } };
}

// Optional evidence from the five-device probe. Count polls, not counter
// fields. Legacy rows have no map/declaration evidence. Never infer it.
const allEight = (values, expected) => Array.isArray(values) && values.length === 8
  && Array.from(values).every(value => value === expected);

function startup(baseline, polls) {
  if (!Array.isArray(polls) || !polls.length || polls.length > 10000) throw Error('startup');
  const audit = counterAudit(baseline);
  const evidence = {};
  const roles = counterLayout();
  let gapAt, gap;
  const record = key => { evidence[key] = (evidence[key] || 0) + 1; };
  let last = 0, firstMissing = 0, lastReturnMs = null, returns = 0, failedReads = 0;
  for (const p of polls) {
    if (!clock(p?.at) || p.at <= last) throw Error('clock');
    last = p.at;
    // A failed API read still breaks continuity. It does not establish that
    // eight counters disappeared from a successful device response.
    if (p.readFailed === true && p.counters != null) throw Error('inconsistent read');
    const failed = p.counters == null;
    if (failed) failedReads++;
    audit.observe(p.counters, failed);
    if (!failed && Array.isArray(p.states) && p.states.includes('read-error')) record('fieldErrorPolls');
    if (allEight(p.counters,null) && allEight(p.states,'counter-missing') && allEight(p.available,false)) {
      record('unavailableKeyGaps');
      if (allEight(p.maps,'empty')) record('emptyMapGaps');
      if (allEight(p.maps,'populated')) record('populatedMapGaps');
      if (allEight(p.declared,true)) {
        record('stillDeclaredGaps');
        if (allEight(p.maps,'empty')) {
          record('declaredEmptyMapGaps');
          // Only start a new episode after the values previously returned.
          if (!gap || gap.allValuesMs !== null) {
            record('declaredGapEpisodes');
            gapAt = last;
            gap = { emptyPolls: 0, appOnlyPolls: 0, failedBeforeValues: 0, failedBeforeReady: 0,
              allValuesMs: null, allAvailableMs: null, readyAtValueReturn: null,
              readyMs: Object.fromEntries(Object.keys(startupReadiness(p)).map(k => [k, null])) };
            evidence.lastDeclaredGap = gap;
            evidence.lastNumericReturnMs = Object.fromEntries(roles.map(([key]) => [key, null]));
          }
          gap.emptyPolls++;
          if (p.scope?.sameApp === 'empty') {
            if (p.scope.otherApps === 'populated') gap.appOnlyPolls++;
            if (p.scope.otherApps === 'populated') record('appScopedGaps');
            if (p.scope.otherApps === 'empty') record('allGroupGaps');
          }
        }
      }
    }
    // Return of numeric values and availability can be many polls apart.
    // Measure elapsed observation time only. Readiness of different devices
    // in separate responses never establishes simultaneous availability.
    if (gap && gap.allAvailableMs === null && failed) {
      gap.failedBeforeReady++;
      if (gap.allValuesMs === null) gap.failedBeforeValues++;
    }
    if (gap && gap.allAvailableMs === null && !failed) {
      const elapsed = last - gapAt;
      for (const [role, indexes] of roles) {
        if (indexes.every(i => counter(p.counters[i]))) evidence.lastNumericReturnMs[role] ??= elapsed;
      }
      const ready = startupReadiness(p);
      for (const [role, ok] of Object.entries(ready)) {
        if (ok) gap.readyMs[role] ??= elapsed;
      }
      if (gap.allValuesMs === null && complete(p.counters)) {
        gap.allValuesMs = elapsed;
        evidence.longestDeclaredReturnMs = Math.max(evidence.longestDeclaredReturnMs ?? 0, elapsed);
        gap.readyAtValueReturn = Object.values(ready).filter(Boolean).length;
        const keys = ['same','newer','older','unknown'];
        if (Array.isArray(p.updates) && p.updates.length === 8 && Array.from(p.updates).every(v => keys.includes(v))) {
          gap.updatesSinceBaseline = Object.fromEntries(keys.map(k => [k, p.updates.filter(v => k === v).length]));
        }
      }
      if (Object.values(ready).every(Boolean)) {
        gap.allAvailableMs = elapsed;
        gap.waitAfterValuesMs = elapsed - gap.allValuesMs;
      }
    }
    if (!complete(p.counters)) {
      if (!firstMissing) firstMissing = last;
    } else if (firstMissing) {
      lastReturnMs = last - firstMissing;
      returns++;
      firstMissing = 0;
    }
  }
  const { drops, missing } = audit.counts;
  // Preserve the old verdict. State independently what was visible and
  // what the old high-water marks can actually prove about returned values.
  const lastPoll = polls[polls.length - 1];
  const ready = Object.values(startupReadiness(lastPoll));
  const visibility = !missing ? 'continuous' : firstMissing ? 'missing' : 'returned';
  const ledger = drops ? 'decrease' : firstMissing ? 'unverified' : 'nondecreasing';
  const cause = !missing ? 'none'
    : failedReads === audit.counts.missingPolls ? 'read_failure'
    : evidence.declaredEmptyMapGaps === audit.counts.missingPolls ? 'declared_empty_maps' : 'other_or_mixed';
  const currentReady = ready.filter(Boolean).length;
  const summary = { visibility, ledger, cause, currentReady, allReady: currentReady === ready.length };
  return { summary, ...audit.counts, ...evidence, ...(failedReads ? {failedReads} : {}), returns, lastReturnMs, pending:!!firstMissing,
    status:drops ? 'decrease' : firstMissing ? 'missing' : missing ? 'returned-with-gap' : 'continuous' };
}

// A separate, optional schedule of cached observations. It cannot change or fill regular slots.
// A late caller may take one observation. Missed deadlines never cause a catch-up loop.
class AnomalyWindow {
  constructor(end) {
    if (!clock(end)) throw Error('deadline');
    this.end = end;
    this.last = 0;
    this.next = null;
    this.cooldown = 0;
    this.until = 0;
  }
  advance(now) {
    if (!clock(now) || now < this.last || now >= this.end) {
      this.end = 0;
      this.next = null;
      return false;
    }
    this.last = now;
    if (now > this.until) this.next = null;
    return true;
  }
  trigger(now) {
    if (!this.advance(now) || now < this.cooldown || now + 5000 >= this.end) return false;
    this.cooldown = now + 300000;
    this.until = Math.min(this.end-1,now+30000);
    this.next = now + 5000;
    return true;
  }
  sample(now) {
    if (!this.advance(now) || this.next === null || now < this.next) return false;
    this.next = now + 5000 <= this.until ? now + 5000 : null;
    return true;
  }
}

// One version, one system and one non-identifying binding epoch. A slot is an observed minute,
// not a substitute for an independent local/cloud receipt. Bursts never enter this array.
function analyseRun({version, epoch, start, baseline, rows, terminal}) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)
    || !Number.isSafeInteger(epoch) || epoch < 0 || !clock(start) || !clock(start+duration+minute)
    || !Array.isArray(rows) || rows.length > 2*slots) throw Error('projection');
  const audit = counterAudit(baseline);
  const index = new Map();
  const windows = new AnomalyWindow(start+duration);
  let proposedWindows = 0;
  let duplicates = 0;
  for (const row of rows) {
    if (!Number.isSafeInteger(row?.slot) || row.slot < 0 || row.slot >= slots
      || row.kind !== 'minute') throw Error('minute');
    if (index.has(row.slot)) { index.set(row.slot,null); duplicates++; }
    else index.set(row.slot,row);
  }
  const coverage = { observed:0, failedReads:0, duplicateSlots:0, missed:0, duplicates, scope:0, timing:0, drift:0 };
  const episodes = fallbackStudy();
  const sources = { local:0, cloudOnly:0, neither:0, socMissing:0, jointLoss:0, nextMinuteReturns:0 };
  const meters = { unavailable:0, no_watts:0, direct:0, relay:0, unverified:0, unknown:0, transportInactive:0 };
  const pairs = { paired:0, rejected:0, repeated:0, lowOpposite:0, opposite:0, oneIdle:0, same:0,
    lowLocalDischarge:0, longestLowRun:0, difference100:0, difference500:0, sameDirection500:0 };
  const reasons = { local:0, cloud:0, both:0, timing:0, scope:0 };
  let localAt=0, cloudAt=0, low=0, sign=0, fallback=false, last=0;
  for (let i=0;i<slots;i++) {
    const row=index.get(i);
    if (!row || !clock(row.now) || Math.floor((row.now-start)/minute)!==i
        || (i===0 && row.now!==start) || row.epoch!==epoch || row.version!==version) {
      if (row===undefined) coverage.missed++;
      else if (row && (row.epoch!==epoch || row.version!==version)) coverage.scope++;
      else if (row) coverage.timing++;
      else coverage.duplicateSlots++;
      audit.interrupt();
      episodes.breakRun();
      low=0;
      fallback=false;
      continue;
    }
    last=row.now;
    // A transport failure cannot supply source, availability or pairing evidence.
    if (row.readFailed === true) {
      if (row.counters != null) throw Error('inconsistent read');
      coverage.failedReads++;
      audit.observe(null, true);
      episodes.breakRun();
      low=0;
      fallback=false;
      continue;
    }
    coverage.observed++;
    if (row.definitionsMatch!==true) coverage.drift++;
    audit.observe(row.counters);
    const m=row.meter;
    const condition=meterCondition(m?.available,m?.numericPower,
      m?.mode==='single_phase' && m.active===true ? m.origin : null);
    meters[condition]++;
    if (m?.transportActive===false) meters.transportInactive++;
    const same=row.sameGroup===true;
    const local=same && row.localScope==='system' && row.direct===true ? row.local : undefined;
    const cloud=same && row.cloudScope==='system' && row.reference==='homey-applied' ? row.cloud : undefined;
    const detail=receiptDiagnostics(local,cloud,row.now);
    const hasLocal=detail.localStatus==='ready', hasCloud=detail.cloudStatus==='ready';
    episodes.observe(hasLocal,hasCloud,row.definitionsMatch===true && same);
    if (hasLocal) sources.local++;
    else if (hasCloud) sources.cloudOnly++;
    else sources.neither++;
    if (row.socFresh!==true) {
      sources.socMissing++;
      if (!hasLocal) sources.jointLoss++;
    }
    // A definition change invalidates both adjacent recovery comparisons.
    if (fallback && hasLocal && row.definitionsMatch === true) sources.nextMinuteReturns++;
    fallback=row.definitionsMatch === true && !hasLocal && hasCloud;
    const pair=comparePower(local,cloud,row.now);
    // Count optional review windows only. Never synthesise observations or start a timer.
    const anomaly = !hasLocal || !hasCloud || row.socFresh!==true || !complete(row.counters)
      || condition==='unavailable' || condition==='no_watts'
      || (pair && (pair.opposite || Math.abs(pair.deltaW)>=500));
    if (anomaly && windows.trigger(row.now)) proposedWindows++;
    if (!pair || !same) {
      reasons[row.sameGroup!==true ? 'scope' : detail.result]++;
      pairs.rejected++;
      low=0;
      continue;
    }
    const repeat=pair.localAt<=localAt || pair.cloudAt<=cloudAt;
    localAt=Math.max(localAt,pair.localAt);
    cloudAt=Math.max(cloudAt,pair.cloudAt);
    if (repeat) { pairs.repeated++; low=0; continue; }
    const kind=powerDirection(pair.localW,pair.cloudW);
    pairs.paired++;
    pairs[kind]++;
    const direction=Math.sign(pair.localW);
    if (kind==='lowOpposite') {
      if (direction<0) pairs.lowLocalDischarge++;
      low=direction===sign ? low+1 : 1;
      pairs.longestLowRun=Math.max(pairs.longestLowRun,low);
    } else low=0;
    sign=direction;
    if (Math.abs(pair.deltaW)>=100) pairs.difference100++;
    if (Math.abs(pair.deltaW)>=500) {
      pairs.difference500++;
      if (kind==='same') pairs.sameDirection500++;
    }
  }
  const fullCoverage=coverage.observed===slots && !duplicates;
  const preserved=terminal?.version===version && terminal.epoch===epoch && clock(terminal.at)
    && terminal.at>=last && terminal.at>=start+duration && terminal.at<start+duration+minute
    && ['identities','settings','history','flows','energyRoles'].every(k=>terminal[k]===true);
  const recovery=episodes.report();
  const completeRun=fullCoverage && preserved && !coverage.drift && !audit.counts.drops
    && !audit.counts.missing && !sources.neither && !sources.socMissing
    && !meters.unavailable && !meters.no_watts && !meters.unknown && !meters.unverified
    && !pairs.repeated && pairs.paired>0 && sources.cloudOnly===recovery.samples
    // Keep the existing one-minute target separate from eventual recovery.
    && recovery.episodes===recovery.recovered && recovery.episodes===sources.nextMinuteReturns && !recovery.extended;
  return {coverage,fullCoverage,preserved,sources,fallback:recovery,pairs,reasons,meters,proposedWindows,counters:audit.counts,
    reviewPower:pairs.difference500>0 || pairs.opposite>0 || pairs.lowOpposite>0,
    monitoring:completeRun?'review-required':'incomplete',physicalControls:false,decision:'hold'};
}

module.exports={analyseRun,startup,AnomalyWindow};

if(require.main===module){
  try {
    const input=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
    if(!['startup','run'].includes(input?.study))throw Error('study');
    const output=input.study==='startup' ? startup(input.baseline,input.polls) : analyseRun(input);
    console.log(JSON.stringify(output));
  } catch {
    console.error('Invalid reliability projection.');
    process.exitCode=1;
  }
}
