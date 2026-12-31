'use strict';

// Offline supplement for one linked battery, one single-phase Dual CT and one
// microinverter. Call after the existing monitor has verified device scope.
// Consume the same support GET. No client, scheduler, credentials or file I/O.
const { recoverySummary } = require('../.homeybuild/lib/recoveryTiming');
const { fallbackStudy, collectionHealth } = require('./stream-soak-continuity.cjs');
const { recoveryStudy, meterRecoveryStudy } = require('./stream-recovery-report.cjs');
const { counterLayout } = require('./stream-startup-probe.cjs');
const { STREAM_5000_POWER_FRESH_MS } = require('../.homeybuild/lib/stream5000Readings');
const { METER_FRESH_MS } = require('../.homeybuild/lib/smartMeterTelemetry');
const { intervalStudy } = require('./stream-soak-intervals.cjs');
const { PairStudy, BatteryHealth, widgetSummary, reliabilitySummary, comparisonSummary } = require('../.homeybuild/lib/streamReliability');
const { MicroGenerationCoverage, safeMicroCoverage } = require('../.homeybuild/lib/microGenerationCoverage');
const { DualCtSinglePhaseFeed, dualCtEnergyRecoverySnapshot } = require('../.homeybuild/lib/dualCtRecoveryDiagnostics');

// Match the candidate that provides the compiled diagnostics. Do not accept
// a previous release merely because it happens to share the same schema.
const VERSION = require('../app.json').version;
if (!/^\d+\.\d+\.\d+$/.test(VERSION)) throw Error('Missing observation version');
const MINUTES = 48 * 60;
const templates = {
  battery: { ...new PairStudy().snapshot(), ...new BatteryHealth().snapshot(), deliverySession: 0, monitorSession: 0 },
  ct: new DualCtSinglePhaseFeed().powerCoverage(),
  micro: new MicroGenerationCoverage().snapshot(false, 0),
};
const sessions = ['deliverySession', 'monitorSession'];
const peaks = new Set(['longestRecoveryMs', 'longestLowRun', 'longestDifference500Run', 'powerMaxMs', 'socMaxMs']);
const statuses = ['reported_zero', 'expired_after_zero', 'partial', 'expired_after_generation',
  'waiting', 'generating', 'write_failed', 'invalid'];
const valid = n => Number.isSafeInteger(n) && n >= 0;
const nonnegative = n => Number.isFinite(n) && n >= 0;
const age = n => nonnegative(n) ? n : null;
const only = rows => Array.isArray(rows) && rows.length === 1 ? rows[0] : null;

// Positive evidence is source-specific. A recent receipt need not coincide
// with a tile update. Silence, a missing scope or a partial PV report cannot
// certify freshness. No raw fields from the support response leave this step.
function recentPower(support, driver, meter, micro) {
  const power = only(driver.readingFreshness);
  const applied = power?.deviceIndex === 0 ? power.readings?.measure_power : null;
  const ct = meter.publication;
  const original = only(support.smartMeters);
  const grid = original?.deviceIndex === 0 ? original.evidence?.activeGrid : null;
  const solar = only(support.developerDelivery.filter(d => d.driverId === 'stream_5000_solar'));
  const status = micro.generationStatus;
  return {
    smartmeter_dual_ct_energy: age(ct?.receiptAgeMs) === null ? null
      : meter.active === true && ['direct','relay'].includes(meter.condition)
        && ct.source === meter.condition && ct.matchesTile === true && ct.receiptAgeMs < 5000,
    stream_5000_system: age(applied?.ageSec) === null ? null
      : applied.applicationStatus === 'applied' && applied.stale === false && applied.ageSec * 1000 < STREAM_5000_POWER_FRESH_MS,
    stream_5000_solar: solar?.deviceIndex !== 0 || age(solar.sourceCheckAgeSec) === null || age(solar.lastPvAgeSec) === null
      ? null : solar.listenerRegistered === true && solar.sourceCheckAgeSec < 120 && solar.lastPvAgeSec * 1000 < STREAM_5000_POWER_FRESH_MS,
    stream_micro: ['generating','reported_zero'].includes(status) ? true
      : ['expired_after_generation','expired_after_zero','write_failed','invalid'].includes(status) ? false : null,
    smartmeter: age(grid?.ageSec) === null || !['direct_meter','linked_installation'].includes(grid.source)
      ? null : grid.stale === false && grid.ageSec * 1000 < METER_FRESH_MS && Number.isFinite(grid.value),
  };
}

function capture(support) {
  if (support?.appVersion !== VERSION) throw Error('Unsupported observation version');
  const driver = only(support.drivers?.filter(d => d.id === 'stream_5000_system'));
  const battery = only(driver?.batteryReliability);
  const recovery = only(driver?.localRecovery);
  const micro = only(support.developerDelivery?.filter(d => d.driverId === 'stream_micro'));
  const meter = dualCtEnergyRecoverySnapshot(only(support.dualCtEnergyRecovery));
  if (driver?.pairedCount !== 1 || !Array.isArray(driver.batteryReliability) || driver.batteryReliability.length > 1
      || (driver.batteryReliability.length === 1 && battery?.deviceIndex !== 0) || micro?.deviceIndex !== 0
      || meter?.mode !== 'single_phase') throw Error('Ambiguous observation scope');
  const fresh = only(driver.readingFreshness);
  const soc = fresh?.deviceIndex === 0 ? fresh.readings?.measure_battery : null;
  const diagram = only(driver.diagramRequests);
  const solar = only(support.developerDelivery.filter(d => d.driverId === 'stream_5000_solar'));
  return {
    version: VERSION,
    appliedSoc: age(soc?.ageSec) === null ? null : soc.stale === false && soc.applicationStatus === 'applied',
    solarListener: solar?.deviceIndex === 0 && typeof solar.listenerRegistered === 'boolean' ? solar.listenerRegistered : null,
    diagram: diagram?.deviceIndex === 0 ? widgetSummary(diagram) : null,
    reconnect: meter.reconnect ?? null,
    recentPower: recentPower(support, driver, meter, micro),
    recovery: recovery?.deviceIndex === 0 ? recoverySummary({ getLocalRecovery: () => recovery }) : null,
    battery: reliabilitySummary({ getBatteryReliability: () => battery }),
    micro: safeMicroCoverage(micro.coverage) ?? null,
    generation: statuses.includes(micro.generationStatus) ? micro.generationStatus : null,
    ct: meter.powerCoverage ?? null,
    ctIntervals: meter.intervalCoverage ?? null,
    ctRecovery: meter.recoveryTiming ?? null,
    condition: meter.condition ?? 'unknown',
    publication: meter.publication ?? null,
    lastAcceptedSec: age(meter.feed.lastAcceptedCt1AgeSec),
    lastPacketSec: age(meter.feed.lastPacketAgeSec),
    lastRejection: meter.feed.lastRejectionReason,
    linkedStatus: meter.linkedPowerStatus,
    lastGap: meter.lastPowerGap ?? null,
    relayCache: meter.linkedRelay?.monitor?.cache ?? null,
    relayAgeSec: age(meter.linkedRelay?.monitor?.cacheAgeSec),
  };
}

function coherent(group, row) {
  if (!row || !Object.entries(templates[group]).every(([key, example]) =>
    typeof example === 'boolean' ? typeof row[key] === 'boolean' : valid(row[key]))) return false;
  if (group === 'micro') {
    const settled = row.projectionConfirmed + row.projectionUnconfirmed + row.projectionFailures;
    const shapes = row.directPositivePartials + row.directZeroPartials + row.componentOnlyPartials + row.otherPartials;
    const partial = row.partialNoAnchor + row.partialExpired + row.partialUnverified + row.partialUnusable + row.partialConflict
      + row.partialEchoOnly + row.inactiveZeroReports + row.componentBreaks + row.singleChannelReports;
    return shapes === row.partialReports && partial === row.partialReports
      && row.singleChannelReports <= row.directPositivePartials && row.inactiveZeroReports <= row.directZeroPartials
      && row.componentBreaks <= row.componentOnlyPartials
      && row.confirmedEchoIntervals + row.singleChannelIntervals <= row.intervals
      && row.singleChannelReports <= row.partialReports && row.singleChannelIntervals * 2 <= row.singleChannelReports
      && row.subWattReports <= row.positiveReports && row.roundedReadbacks <= row.projectionConfirmed
      && row.singleChannelMs <= row.coveredMs && (row.singleChannelMs > 0) === (row.singleChannelIntervals > 0)
      && row.wholeWhAdvances <= row.energyAdvances
      && row.energyAdvances <= row.intervals && row.energyAdvances <= row.positiveReports
      && row.projectionAttempts >= settled && row.projectionAttempts - settled <= 1;
  }
  if (group === 'ct') {
    const open = row.interruptions - row.recoveries - row.unresolvedGaps;
    return row.interruptions === row.netOnlyStarts + row.expiredStarts + row.otherStarts
      && row.recoveries === row.recoveredDirect + row.recoveredRelay && (open === 0 || open === 1)
      && row.longestRecoveryMs <= row.observedRecoveryMs
      && (row.recoveries > 0 ? row.longestRecoveryMs > 0 : row.observedRecoveryMs === 0);
  }
  if (!comparisonSummary(row) || row.difference500AfterStep !== row.stepLocalOnly + row.stepCloudOnly + row.stepBoth) return false;
  const directions = row.oppositePersistedNext + row.oppositeReversedNext + row.oppositeResolvedNext
    + row.oppositeIndeterminateNext + row.oppositeInterrupted;
  if (row.opposite !== row.oppositeAfterStep + row.oppositeWithoutStep + row.oppositeUnanchored
    || directions > row.opposite || row.opposite - directions > 1
    || row.timeoutFailures !== row.timeoutOpening + row.timeoutMain + row.timeoutClosing + row.timeoutUnattributed
    || row.timeoutFailures > row.bothMissing) return false;
  const reviewed = row.difference500NextUnder100 + row.difference500Next100To499
    + row.difference500Next500 + row.difference500Interrupted;
  if (row.difference500 < reviewed || row.difference500 - reviewed > 1) return false;
  return row.paired === row.pairedUnder1s + row.paired1To2s + row.paired2To5s
    && row.paired === row.same + row.oneIdle + row.lowOpposite + row.opposite
    && row.difference500 <= row.difference100 && row.difference100 <= row.paired
    && row.difference500 === row.difference500Under1s + row.difference500At1To2s + row.difference500At2To5s
    && row.difference500 === row.difference500LocalLater + row.difference500CloudLater + row.difference500Simultaneous
    && row.difference500 === row.difference500AfterStep + row.difference500WithoutStep + row.difference500Unanchored;
}

// The calling monitor can associate its existing, independently read
// microinverter capability with each support sample. No array position,
// Home Battery or whole-system Solar reading can stand in for this device.
function invalidMicroEndpoint(row) {
  return row.readFailed === true || row.definitionsMatch === false || row.sameGroup === false
    || (row.checkpointFailures !== undefined && row.checkpointFailures !== 0)
    || (row.counters !== undefined && (!Array.isArray(row.counters) || row.counters.length !== 8
      || row.counters[microIndex] !== row.microKWh));
}

function microCounterStatus(samples, group, protectedChecks) {
  if (samples.every(row => row.microKWh === undefined)) return 'unobserved';
  let previous;
  let advanced = false;
  let missing = false;
  for (const row of samples) {
    const value = row.microKWh;
    if (invalidMicroEndpoint(row)) missing = true;
    if (!Number.isFinite(value) || value < 0) {
      missing = true;
      // Retain the last known floor only to detect a subsequent decrease.
      continue;
    }
    if (previous !== undefined && value < previous) return 'decrease';
    if (previous !== undefined && value > previous) advanced = true;
    previous = value;
  }
  if (missing || group.missing || group.resets || samples.length < 2 || group.compared !== samples.length - 1) {
    return 'incomplete';
  }
  if (protectedChecks) return 'protected';
  if (advanced) return 'advanced';
  // A single crossing can still display the same whole Wh after rounding.
  // This flag prompts a same-window comparison, never an automatic correction.
  return group.counts.wholeWhAdvances >= 2 ? 'flat_with_progress' : 'flat';
}

// Classify the latest observed expiry and wake, without guessing daylight
// or measuring a physical outage. Never retain watts, a timestamp or a total.
// Expiry is expected during sleep. It is not a failed daylight comparison.
function microWake(samples) {
  const keys = Object.keys(templates.micro).filter(k => typeof templates.micro[k] === 'number');
  let start, prev;
  let result = { state: 'unobserved' };
  for (const row of samples) {
    const { at, coverage: point, microKWh } = row;
    const expired = point.generation === 'expired_after_zero' || point.generation === 'expired_after_generation';
    const m = point.micro;
    if (expired && (start === undefined || result.toPowerMs !== null)) {
      result = { state: 'awaiting_power', toPowerMs: null, toIntervalMs: null, toMeterMs: null };
      start = at;
      prev = undefined;
    }
    if (start === undefined || result.state === 'observed') continue;
    const before = prev?.coverage.micro;
    if (invalidMicroEndpoint(row) || !coherent('micro', m) || m.readOnly || m.checkpointFailures || row.checkpointFailures !== 0
        || row.definitionsMatch !== true || typeof row.microAvailable !== 'boolean'
        || !Number.isFinite(microKWh) || microKWh < 0 || !statuses.includes(point.generation)
        || ['invalid', 'write_failed'].includes(point.generation)
        || (prev && (Math.abs(at - prev.at - 60000) > 10000 || microKWh < prev.microKWh
          || keys.some(k => m[k] < before[k]) || m.projectionFailures > before.projectionFailures
          || m.projectionUnconfirmed > before.projectionUnconfirmed))) {
      result = { state: 'incomplete' };
      start = undefined;
      continue;
    }
    // The microinverter tuple is total PV, PV1, PV2 and grid. Neither a
    // grid receipt nor a cached positive value establishes a new full report.
    const active = before && row.microAvailable && ['generating', 'partial'].includes(point.generation)
      && Number.isFinite(row.solarW?.[0]) && row.solarW[0] >= 1
      && m.positiveReports - before.positiveReports > m.subWattReports - before.subWattReports;
    if (active) {
      result.toPowerMs ??= at - start;
      result.state = result.toIntervalMs === null ? 'awaiting_interval' : 'awaiting_meter';
      if (m.energyAdvances > before.energyAdvances && m.coveredMs > before.coveredMs) {
        result.toIntervalMs ??= at - start;
        result.state = 'awaiting_meter';
      }
    }
    // A higher retained floor or external tile change alone cannot prove
    // that the inverter projected any of its newly measured generation.
    if (result.toIntervalMs !== null && prev && row.microAvailable
        && m.projectionConfirmed > before.projectionConfirmed && microKWh > prev.microKWh) {
      result.toMeterMs = at - start;
      result.state = 'observed';
    }
    prev = row;
  }
  return result;
}

// The counters are asynchronous. Compare changes between two complete
// minute samples only. The same interval is not evidence of a common cause.
function overlapStudy(start) {
  const counts = {
    compared: 0, both: 0, timeoutOnly: 0, ctOnly: 0, neither: 0,
    excluded: { timing: 0, scope: 0, continuity: 0, activity: 0 },
    delayedRefreshIntervals: 0, delayedWithBoth: 0,
    solarChecks: 0, solarUnavailable: 0, solarUnavailableWithBoth: 0,
    sourceChecks: 0, cloudOnly: 0, neitherSource: 0,
  };
  const progressed = (a, b, keys) => keys.some(key => b[key] > a[key]);
  let previous;
  function observe(sample, consecutive) {
    const before = previous;
    previous = sample;
    if (!before) return;
    const { excluded } = counts;
    const elapsed = sample.at - before.at;
    if (Math.abs(elapsed - 60000) > 10000 || (before.at - start) % 60000 > 10000
      || (sample.at - start) % 60000 > 10000) { excluded.timing++; return; }
    if ([before, sample].some(row => row.definitionsMatch !== true || row.tileAgrees !== true)) {
      excluded.scope++;
      return;
    }
    if (!consecutive) { excluded.continuity++; return; }
    const { battery: a, ct: x } = before.coverage;
    const { battery: b, ct: y } = sample.coverage;
    if (a.clockBreaks !== b.clockBreaks || x.clockBreaks !== y.clockBreaks || x.unknown !== y.unknown || x.unverified !== y.unverified
      || x.unresolvedGaps !== y.unresolvedGaps || !progressed(x, y, ['direct', 'relay', 'no_watts', 'unavailable'])
      || !progressed(a, b, ['healthy', 'powerMissingOnly', 'socMissingOnly', 'bothMissing'])) {
      excluded.activity++;
      return;
    }
    const timeout = b.timeoutFailures > a.timeoutFailures;
    const interrupted = y.interruptions > x.interruptions;
    counts.compared++;
    if (timeout) counts[interrupted ? 'both' : 'timeoutOnly']++;
    else counts[interrupted ? 'ctOnly' : 'neither']++;
    if (y.delayedRefreshes > x.delayedRefreshes) {
      counts.delayedRefreshIntervals++;
      if (timeout && interrupted) counts.delayedWithBoth++;
    }
    // These are point observations at the end of each interval, not durations.
    if (typeof sample.solarAvailable === 'boolean') {
      counts.solarChecks++;
      if (!sample.solarAvailable) {
        counts.solarUnavailable++;
        if (timeout && interrupted) counts.solarUnavailableWithBoth++;
      }
    }
    if (typeof sample.local === 'boolean' && typeof sample.cloud === 'boolean') {
      counts.sourceChecks++;
      if (!sample.local) counts[sample.cloud ? 'cloudOnly' : 'neitherSource']++;
    }
  }
  return { counts, observe };
}

// Never combine minute comparisons with the app's independently received pairs.
// Peaks already accumulated before slot zero are labelled session maxima.
// Supplemental only. The authoritative audit still checks against the
// preservation baseline. This study starts at the first observed minute.
function counterStudy(start) {
  const roles = counterLayout();
  const availability = { smartmeter_dual_ct_energy:'ctAvailable', stream_5000_system:'systemAvailable',
    stream_5000_solar:'solarAvailable', stream_micro:'microAvailable', smartmeter:'meterAvailable' };
  const counts = Object.fromEntries(roles.map(([name]) => [name, {
    visible:0, missing:0, belowHigh:0, restored:0, visibleWhileUnavailable:0,
    recentPower:0, noRecentPower:0, unknownPower:0, recentPowerReturns:0, returnWithRecentPower:0,
  }]));
  const highs = Array(8).fill(null);
  const before = new Map();
  let studied = false;
  function observe(row, adjacent) {
    const values = row.counters;
    if (row.definitionsMatch !== true || row.sameGroup === false || row.readFailed === true || values == null) {
      before.clear();
      return;
    }
    // Retain observed same-source decreases even when a failed checkpoint
    // or a late observer prevents credit for a recovery on either side.
    const timely = (row.at - start) % 60000 <= 10000;
    const recoverable = timely && (row.checkpointFailures === undefined || row.checkpointFailures === 0);
    if (!adjacent || !recoverable) before.clear();
    if (!Array.isArray(values) || values.length !== highs.length) throw Error('Invalid counter shape');
    studied = true;
    for (const [role, indices] of roles) {
      const stat = counts[role];
      const old = before.get(role);
      const power = row.coverage.recentPower?.[role];
      const known = indices.every(i => highs[i] !== null);
      const visible = indices.every(i => nonnegative(values[i]));
      let lower = false;
      for (const i of indices) {
        if (!nonnegative(values[i])) continue;
        if (highs[i] !== null && values[i] < highs[i]) lower = true;
        else highs[i] = values[i];
      }
      stat[visible ? 'visible' : 'missing']++;
      stat[power === true ? 'recentPower' : power === false ? 'noRecentPower' : 'unknownPower']++;
      if (lower) stat.belowHigh++;
      if (visible && row[availability[role]] === false) stat.visibleWhileUnavailable++;
      if (power === true && old?.power === false) stat.recentPowerReturns++;
      if (visible && known && !lower && old?.visible === false) {
        stat.restored++;
        if (power === true) stat.returnWithRecentPower++;
      }
      if (recoverable) before.set(role,{visible,power});
    }
  }
  return {observe, report: () => studied ? { counterHealth:counts } : {}};
}

function coverageReport(start, samples, clock) {
  if (!valid(start) || !valid(start + (MINUTES + 1) * 60000) || !samples.length || samples[0]?.at !== start)
    throw Error('Missing baseline');
  const groups = {};
  for (const [name, template] of Object.entries(templates)) {
    const counts = Object.fromEntries(Object.entries(template).filter(([k, v]) => !peaks.has(k) && !sessions.includes(k) && typeof v === 'number'));
    groups[name] = { counts, sessionMax: {}, missing: 0, resets: 0, compared: 0 };
    if (name === 'battery') groups[name].sessionChanges = { deliverySession: 0, monitorSession: 0 };
  }
  let lastSlot = -1, readOnlyChecks = 0, incompleteEvidence = 0;
  // A missing sample breaks interval arithmetic. Keep the last valid row
  // separately so a restarted session cannot be hidden behind that gap.
  const prev = {};
  const lastValid = {};
  const overlap = overlapStudy(start);
  const recovery = recoveryStudy(start, clock?.cutAt);
  const ctRecovery = meterRecoveryStudy(start);
  const counters = counterStudy(start);
  const fallback = fallbackStudy();
  const intervals = intervalStudy(start);
  for (const sample of samples) {
    const { at } = sample;
    const point = sample.readFailed === true ? {version:sample.coverage?.version} : sample.coverage;
    const priorBattery = prev.battery;
    const lastBattery = groups.battery.compared;
    const lastMeter = groups.ct.compared;
    const previousComparisons = lastMeter + lastBattery;
    const slot = Math.floor((at - start) / 60000);
    if (!valid(at) || slot <= lastSlot || slot > MINUTES || (sample.slot !== undefined && sample.slot !== slot))
      throw Error('Invalid observation slot');
    if (point?.version !== VERSION || (sample.version !== undefined && sample.version !== VERSION))
      throw Error('Observation version changed');
    if (sample.readFailed === true && sample.counters != null) throw Error('inconsistent read');
    counters.observe(sample, slot === lastSlot + 1);
    let incomplete = !point.publication || !point.generation || !point.linkedStatus || point.condition === 'unknown';
    if (point.micro?.readOnly === true) readOnlyChecks++;
    for (const [name, group] of Object.entries(groups)) {
      const row = point[name];
      if (!coherent(name, row)) {
        incomplete = true;
        group.missing++;
        delete prev[name];
        continue;
      }
      const before = prev[name];
      const keys = Object.keys(group.counts);
      const maxima = Object.keys(templates[name]).filter(k => peaks.has(k));
      for (const key of maxima) group.sessionMax[key] = Math.max(group.sessionMax[key] || 0, row[key]);
      const known = lastValid[name];
      // Even increasing totals can belong to a new reader or cloud session.
      // Report each changed boundary, but skip the affected interval only once.
      const changed = known && name === 'battery' ? sessions.filter(k => row[k] !== known[k]) : [];
      for (const key of changed) group.sessionChanges[key]++;
      if (changed.length || (known && [...keys, ...maxima].some(k => row[k] < known[k]))) group.resets++;
      else if (before && slot === lastSlot + 1) {
        for (const key of keys) {
          const total = group.counts[key] + (row[key] - before[key]);
          if (!valid(total)) throw Error('Invalid observation total');
          group.counts[key] = total;
        }
        group.compared++;
      }
      prev[name] = row;
      lastValid[name] = row;
    }
    // The normal per-source checks already exclude resets, a change of
    // observation session, skipped slots and both sides of missing samples.
    const continuous = groups.battery.compared === lastBattery + 1;
    if (!continuous || point.battery.clockBreaks !== priorBattery.clockBreaks) fallback.breakRun();
    fallback.observe(sample.local,sample.cloud,sample.definitionsMatch === true && sample.checkpointFailures === 0
      && !sample.readFailed && sample.sameGroup !== false && coherent('battery',point.battery)
      && (sample.slot === undefined || sample.slot === slot) && (at-start)%60000<=10000);
    ctRecovery.observe(sample, groups.ct.compared === lastMeter + 1);
    const accepted = recovery.observe(sample, continuous);
    intervals.observe(sample, continuous && point.battery.clockBreaks === priorBattery.clockBreaks,
      groups.ct.compared === lastMeter + 1, accepted);
    overlap.observe(sample, groups.ct.compared + groups.battery.compared === previousComparisons + 2);
    if (incomplete) incompleteEvidence++;
    lastSlot = slot;
  }
  // A full timetable proves only sampling coverage. The existing preservation,
  // availability and accuracy checks must still run separately.
  return {
    ...(clock ? { collection: collectionHealth({ ...clock, start, last:samples.at(-1).at, lastSlot, observed:samples.length }) } : {}),
    observations: samples.length, plannedObservations: MINUTES + 1,
    elapsedMinutes: lastSlot, plannedMinutes: MINUTES, missedThroughLatest: lastSlot + 1 - samples.length,
    readOnlyChecks, incompleteEvidence, groups, overlap: overlap.counts,
    intervals: intervals.report(), fallback: fallback.report(), recovery: recovery.report(), ctRecovery: ctRecovery.report(),
    ...counters.report(),
    microCounter: microCounterStatus(samples, groups.micro, readOnlyChecks),
    microWake: microWake(samples),
  };
}

// Offline comparison for a preselected half hour. The caller binds the individual
// inverter and verifies that the native register covers the same device and day.
// Never derive kWh from sampled watts or use a counter position as identity.
const microKeys = Object.keys(templates.micro).filter(k => typeof templates.micro[k] === 'number');
const microIndex = counterLayout().find(([role]) => role === 'stream_micro')[1][0];

function compareMicroDaylight(samples, native) {
  if (!Array.isArray(samples) || samples.length !== 31) return { status:'incomplete', reason:'sample_count' };
  return daylightWindow(samples,native);
}

// Consider the first window only. A missed or invalid row makes even a
// partial window incomplete as soon as it is seen.
function daylightWindow(samples, native) {
  const incomplete = reason => ({ status: 'incomplete', reason });
  const first = samples[0], last = samples[30];
  const keys = microKeys;
  let prev;
  for (const [i, row] of samples.entries()) {
    const m = row?.coverage?.micro;
    if (row?.version !== VERSION || row.coverage?.version !== VERSION || !coherent('micro', m)) {
      return incomplete('incompatible_report');
    }
    if (!valid(row.at) || !valid(row.slot) || row.slot !== first.slot + i ||
        Math.abs(row.at - first.at - i * 60000) > 10000 || (prev && Math.abs(row.at - prev.at - 60000) > 10000)) {
      return incomplete('timing');
    }
    if (row.readFailed !== undefined && row.readFailed !== false) return incomplete('read_failed');
    if (row.sameGroup === false || row.sameInverter === false) return incomplete('source_changed');
    if (row.definitionsMatch !== true || row.microAvailable !== true || m.readOnly ||
        !['generating', 'partial', 'reported_zero'].includes(row.coverage.generation)) {
      return incomplete('inverter_unverified');
    }
    if (!Number.isFinite(row.microKWh) || row.microKWh < 0 || !Number.isFinite(row.microKWh * 1000)) {
      return incomplete('missing_meter');
    }
    if (row.counters !== undefined && (!Array.isArray(row.counters) || row.counters.length !== 8 ||
        row.counters[microIndex] !== row.microKWh)) return incomplete('meter_mismatch');
    if (prev && row.microKWh < prev.microKWh) return incomplete('counter_decrease');
    if (prev && keys.some(k => m[k] < prev.coverage.micro[k])) return incomplete('diagnostic_reset');
    if (row.checkpointFailures !== 0 || m.checkpointFailures !== 0) return incomplete('checkpoint_failure');
    prev = row;
  }
  if (!last) return {status:'observing', samples:samples.length};
  const a = first.coverage.micro, b = last.coverage.micro;
  const counts = Object.fromEntries(keys.map(k => [k, b[k] - a[k]]));
  const pendingWrite = m => m.projectionAttempts > m.projectionConfirmed + m.projectionUnconfirmed + m.projectionFailures;
  if (counts.projectionFailures || counts.projectionUnconfirmed || pendingWrite(a) || pendingWrite(b)) {
    return incomplete('write_unverified');
  }
  // Coverage counts describe work committed in the window. An interval may
  // have started before the baseline or still be pending when sampling ends.
  const changeWh = (x, y) => Number(((y - x) * 1000).toFixed(6));
  const homeyWh = changeWh(first.microKWh, last.microKWh);
  const report = { homeyWh, counts, pendingAtStart: a.awaitingConfirmation, pendingAtEnd: b.awaitingConfirmation };
  const unresolved = reason => ({ ...report, status: 'unresolved', reason });
  if (counts.positiveReports - counts.subWattReports < 2) return unresolved('insufficient_generation');
  // Neither an increasing display nor a pair of isolated positive packets
  // can certify that power was integrated. Do not bridge unobserved time.
  if (!counts.coveredMs || !counts.intervals || !counts.energyAdvances) return unresolved('missing_coverage');
  if (!counts.projectionConfirmed && homeyWh > 0) return unresolved('unconfirmed_advance');
  report.elapsedMs = last.at - first.at;
  report.coverage = counts.coveredMs < report.elapsedMs ? 'partial' :
    counts.coveredMs === report.elapsedMs ? 'matched_duration' : 'crosses_boundary';
  if (native?.driver !== 'stream_micro' || native.sameInverter !== true || native.samePeriod !== true) {
    return unresolved('native_scope');
  }
  for (const [point, row] of [[native.start, first], [native.end, last]]) {
    if (!valid(point?.at) || Math.abs(point.at - row.at) > 10000 ||
        !Number.isFinite(point.kWh) || point.kWh < 0 || !Number.isFinite(point.kWh * 1000)) {
      return unresolved('native_endpoint');
    }
  }
  if (Math.abs(native.end.at - native.start.at - report.elapsedMs) > 10000) return unresolved('native_duration');
  if (native.end.kWh < native.start.kWh) return unresolved('native_decrease');
  if (native.period !== undefined && native.period !== 'lifetime') {
    if (native.period !== 'daily' || typeof native.timeZone !== 'string' || !native.timeZone.trim()) {
      return unresolved('native_period');
    }
    try {
      const date = new Intl.DateTimeFormat('en-GB',{timeZone:native.timeZone});
      const days = new Set([native.start.at,native.end.at,first.at,last.at].map(at=>date.format(at)));
      if (days.size !== 1) return unresolved('native_day_boundary');
    } catch { return unresolved('native_period'); }
  }
  const nativeWh = changeWh(native.start.kWh, native.end.kWh);
  if (!Number.isFinite(native.stepWh) || native.stepWh <= 0 || nativeWh <= native.stepWh) {
    return unresolved('native_resolution');
  }
  // Return a signed difference, never an automatic accuracy verdict.
  return { ...report, status: 'compared', nativeWh, nativeStepWh: native.stepWh,
    differenceWh: Number((homeyWh - nativeWh).toFixed(6)) };
}

// For the next offline monitor only. The caller must bind the same inverter
// across the run. Anchor the FIRST qualifying fresh generation and preserve
// any subsequent gap instead of searching for a more flattering half hour.
function firstMicroDaylight(samples, native) {
  if (!Array.isArray(samples) || samples.length > MINUTES + 1) throw Error('Invalid observation list');
  let previous;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i], m = sample?.coverage?.micro;
    if (sample?.version !== VERSION || sample.coverage?.version !== VERSION ||
        !valid(sample.slot) || !valid(sample.at) || (previous && sample.slot <= previous.slot)) {
      return {status:'incomplete',reason:'incompatible_report'};
    }
    const prior = previous?.coverage.micro;
    const eligible = previous && sample.slot === previous.slot + 1 && Math.abs(sample.at - previous.at - 60000) <= 10000
      && sample.definitionsMatch === true && sample.microAvailable === true && previous.definitionsMatch === true
      && coherent('micro', m) && coherent('micro', prior) && !m.readOnly && !prior.readOnly
      && ['generating','partial'].includes(sample.coverage.generation)
      && Number.isFinite(sample.solarW?.[0]) && sample.solarW[0] >= 1
      && !sample.readFailed && !previous.readFailed && microKeys.every(k => m[k] >= prior[k])
      && m.positiveReports - prior.positiveReports > m.subWattReports - prior.subWattReports;
    if (eligible) {
      const window = samples.slice(i, i + 31);
      const result = daylightWindow(window, native);
      return { ...result, startSlot:sample.slot };
    }
    previous = sample;
  }
  return {status:'awaiting_generation'};
}

module.exports = { capture, coverageReport, compareMicroDaylight, firstMicroDaylight };
