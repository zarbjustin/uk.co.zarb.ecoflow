'use strict';

// Offline supplement for one linked battery, one single-phase Dual CT and one
// microinverter. Call after the existing monitor has verified device scope.
// Consume the same support GET. No client, scheduler, credentials or file I/O.
const { PairStudy, BatteryHealth, reliabilitySummary } = require('../.homeybuild/lib/streamReliability');
const { MicroGenerationCoverage, safeMicroCoverage } = require('../.homeybuild/lib/microGenerationCoverage');
const { DualCtSinglePhaseFeed, dualCtEnergyRecoverySnapshot } = require('../.homeybuild/lib/dualCtRecoveryDiagnostics');

const VERSION = '2.17.4';
const MINUTES = 48 * 60;
const templates = {
  battery: { ...new PairStudy().snapshot(), ...new BatteryHealth().snapshot() },
  ct: new DualCtSinglePhaseFeed().powerCoverage(),
  micro: new MicroGenerationCoverage().snapshot(false, 0),
};
const peaks = new Set(['longestLowRun', 'longestDifference500Run', 'powerMaxMs', 'socMaxMs']);
const statuses = ['reported_zero', 'expired_after_zero', 'partial', 'expired_after_generation',
  'waiting', 'generating', 'write_failed', 'invalid'];
const valid = n => Number.isSafeInteger(n) && n >= 0;
const age = n => Number.isFinite(n) && n >= 0 ? n : null;
const only = rows => Array.isArray(rows) && rows.length === 1 ? rows[0] : null;

function capture(support) {
  if (support?.appVersion !== VERSION) throw Error('Unsupported observation version');
  const driver = only(support.drivers?.filter(d => d.id === 'stream_5000_system'));
  const battery = only(driver?.batteryReliability);
  const micro = only(support.developerDelivery?.filter(d => d.driverId === 'stream_micro'));
  const meter = dualCtEnergyRecoverySnapshot(only(support.dualCtEnergyRecovery));
  if (driver?.pairedCount !== 1 || !Array.isArray(driver.batteryReliability) || driver.batteryReliability.length > 1
      || (driver.batteryReliability.length === 1 && battery?.deviceIndex !== 0) || micro?.deviceIndex !== 0
      || meter?.mode !== 'single_phase') throw Error('Ambiguous observation scope');
  return {
    version: VERSION,
    battery: reliabilitySummary({ getBatteryReliability: () => battery }),
    micro: safeMicroCoverage(micro.coverage) ?? null,
    generation: statuses.includes(micro.generationStatus) ? micro.generationStatus : null,
    ct: meter.powerCoverage ?? null,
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
  if (group === 'ct') return row.interruptions === row.netOnlyStarts + row.expiredStarts + row.otherStarts;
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
function microCounterStatus(samples, group, protectedChecks) {
  if (samples.every(row => row.microKWh === undefined)) return 'unobserved';
  let previous;
  let advanced = false;
  let missing = false;
  for (const { microKWh: value } of samples) {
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

// Never combine minute comparisons with the app's independently received pairs.
// Peaks already accumulated before slot zero are labelled session maxima.
function coverageReport(start, samples) {
  if (!valid(start) || !valid(start + (MINUTES + 1) * 60000) || !samples.length || samples[0]?.at !== start)
    throw Error('Missing baseline');
  const groups = {};
  for (const [name, template] of Object.entries(templates)) {
    const counts = Object.fromEntries(Object.entries(template).filter(([k, v]) => !peaks.has(k) && typeof v === 'number'));
    groups[name] = { counts, sessionMax: {}, missing: 0, resets: 0, compared: 0 };
  }
  let lastSlot = -1, readOnlyChecks = 0, incompleteEvidence = 0;
  // A missing sample breaks interval arithmetic. Keep the last valid row
  // separately so a restarted session cannot be hidden behind that gap.
  const prev = {};
  const lastValid = {};
  for (const { at, coverage: point } of samples) {
    const slot = Math.floor((at - start) / 60000);
    if (!valid(at) || slot <= lastSlot || slot > MINUTES) throw Error('Invalid observation slot');
    if (point?.version !== VERSION) throw Error('Observation version changed');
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
      if (known && [...keys, ...maxima].some(k => row[k] < known[k])) group.resets++;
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
    if (incomplete) incompleteEvidence++;
    lastSlot = slot;
  }
  // A full timetable proves only sampling coverage. The existing preservation,
  // availability and accuracy checks must still run separately.
  return {
    observations: samples.length, plannedObservations: MINUTES + 1,
    elapsedMinutes: lastSlot, plannedMinutes: MINUTES, missedThroughLatest: lastSlot + 1 - samples.length,
    readOnlyChecks, incompleteEvidence, groups,
    microCounter: microCounterStatus(samples, groups.micro, readOnlyChecks),
  };
}

// Offline comparison for a preselected half hour. The caller binds the individual
// inverter and verifies that the native register covers the same device and day.
// Never derive kWh from sampled watts or use a counter position as identity.
function compareMicroDaylight(samples, native) {
  const incomplete = reason => ({ status: 'incomplete', reason });
  if (!Array.isArray(samples) || samples.length !== 31) return incomplete('sample_count');
  const first = samples[0], last = samples[30];
  const keys = Object.keys(templates.micro).filter(k => typeof templates.micro[k] === 'number');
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
    if (row.definitionsMatch !== true || row.microAvailable !== true || m.readOnly ||
        !['generating', 'partial', 'reported_zero'].includes(row.coverage.generation)) {
      return incomplete('inverter_unverified');
    }
    if (!Number.isFinite(row.microKWh) || row.microKWh < 0 || !Number.isFinite(row.microKWh * 1000)) {
      return incomplete('missing_meter');
    }
    if (prev && row.microKWh < prev.microKWh) return incomplete('counter_decrease');
    if (prev && keys.some(k => m[k] < prev.coverage.micro[k])) return incomplete('diagnostic_reset');
    if (row.checkpointFailures !== 0 || m.checkpointFailures !== 0) return incomplete('checkpoint_failure');
    prev = row;
  }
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
  if (native?.driver !== 'stream_micro' || native.sameInverter !== true || native.samePeriod !== true) {
    return unresolved('native_scope');
  }
  for (const [point, row] of [[native.start, first], [native.end, last]]) {
    if (!valid(point?.at) || Math.abs(point.at - row.at) > 10000 ||
        !Number.isFinite(point.kWh) || point.kWh < 0 || !Number.isFinite(point.kWh * 1000)) {
      return unresolved('native_endpoint');
    }
  }
  if (native.end.kWh < native.start.kWh) return unresolved('native_decrease');
  const nativeWh = changeWh(native.start.kWh, native.end.kWh);
  if (!Number.isFinite(native.stepWh) || native.stepWh <= 0 || nativeWh <= native.stepWh) {
    return unresolved('native_resolution');
  }
  // Return a signed difference, never an automatic accuracy verdict.
  return { ...report, status: 'compared', nativeWh, nativeStepWh: native.stepWh,
    differenceWh: Number((homeyWh - nativeWh).toFixed(6)) };
}

module.exports = { capture, coverageReport, compareMicroDaylight };
