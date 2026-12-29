'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSupportSnapshot } = require('../.homeybuild/lib/supportSnapshot');
const { PairStudy, BatteryHealth } = require('../.homeybuild/lib/streamReliability');
const { comparePower } = require('../.homeybuild/lib/stream5000PairDiagnostics');
const { MicroGenerationCoverage } = require('../.homeybuild/lib/microGenerationCoverage');
const { DualCtSinglePhaseFeed, dualCtEnergyRecoverySnapshot } = require('../.homeybuild/lib/dualCtRecoveryDiagnostics');
const { capture, coverageReport, compareMicroDaylight } = require('../scripts/stream-reliability-soak.cjs');

const start = 100000;
const at = (slot, coverage) => ({ at: start + slot * 60000, coverage });
const direct = { source: 'direct', receiptAgeMs: 47, matchesTile: true };
function fixture() {
  const pair = new PairStudy();
  const health = new BatteryHealth();
  const feed = new DualCtSinglePhaseFeed();
  const micro = new MicroGenerationCoverage();
  const devices = {
    stream_5000_system: [{ getBatteryReliability: () => ({ ...health.snapshot(), ...pair.snapshot() }) }],
    stream_micro: [{
      getData: () => ({ sn: 'PRIVATE_MICRO' }), generationStatus: () => 'partial',
      getMicroCoverage: () => micro.snapshot(false, 0),
    }],
    smartmeter_dual_ct_energy: [{ getDualCtEnergyDiagnostics: () => ({
      mode: 'single_phase', active: true, availability: true, numericPower: true,
      publication: direct, linkedPowerStatus: 'direct_ct1_active', powerCoverage: feed.powerCoverage(),
      feed: feed.snapshot(start + 5000), lastPowerGap: feed.lastPowerGap(start + 5000),
      linkedRelay: { monitor: { cache: 'same_meter', cacheAgeSec: 2 } },
    }) }],
  };
  const report = () => createSupportSnapshot({
    manifest: { version: '2.17.4' }, settings: { get: () => false },
    drivers: { getDriver: id => ({ getDevices: () => devices[id] || [] }) },
  });
  return { pair, health, feed, micro, report, sample: slot => at(slot, capture(report())) };
}

test('supplement uses existing support fields, sees a recovery between minute checks and ignores unrelated fields', () => {
  const { pair, health, feed, micro, sample, report } = fixture();
  feed.observeTile(start, true, true, direct);
  health.update(start, true, true);
  const first = sample(0);
  feed.observeTile(start + 1000, false, false);
  feed.recordPowerGap('sample_expired', start + 1000);
  feed.observeTile(start + 2000, true, true, { source: 'relay', matchesTile: true });
  feed.observeTile(start + 3000, true, true, direct);
  feed.outcome('anchor', start + 3000);
  health.update(start + 10000, false, false, 'timeout');
  health.update(start + 20000, true, true);
  micro.invalid();
  for (let i = 0; i < 6; i++) {
    const t = start + 10000 * i;
    pair.observe(comparePower({ at: t, value: 1823 }, { at: t + 1100, value: 973 }, t + 1100));
  }
  const support = report();
  support.dualCtEnergyRecovery[0].publication.device = 'PRIVATE_SERIAL';
  support.developerDelivery[0].coverage.sn = 'PRIVATE_INVERTER';
  support.drivers.find(d => d.id === 'stream_5000_system').batteryReliability[0].user = 'PRIVATE';
  const point = capture(support);
  assert.equal(point.condition, 'direct');
  assert.deepEqual(point.publication, direct);
  assert.equal(point.lastAcceptedSec, 2);
  assert.equal(point.relayCache, 'same_meter');
  assert.deepEqual(point.lastGap, { reason: 'sample_expired', ageSec: 4 });
  const result = coverageReport(start, [first, at(1, point)]);
  assert.equal(result.groups.ct.counts.interruptions, 1);
  assert.equal(result.groups.ct.counts.recoveries, 1);
  assert.equal(result.groups.ct.counts.relay, 1);
  assert.equal(result.groups.micro.counts.invalidReports, 1);
  const battery = result.groups.battery;
  assert.equal(battery.counts.difference500At1To2s, 6);
  assert.equal(battery.counts.difference500WithoutStep, 5);
  assert.equal(battery.sessionMax.longestDifference500Run, 6);
  assert.equal(battery.counts.timeoutFailures, 1);
  assert.equal(battery.counts.socReturns, 1);
  assert.doesNotMatch(JSON.stringify([point, result]), /PRIVATE|1823|973/);
});

test('missing, mixed, multiple or incompatible devices cannot silently supply comparison data', () => {
  const { report } = fixture();
  for (const mutate of [
    s => { s.appVersion = '2.16.2'; },
    s => { s.appVersion = '2.17.1'; },
    s => { s.appVersion = '2.17.2'; },
    s => { s.appVersion = '2.17.3'; },
    s => { s.dualCtEnergyRecovery[0].mode = 'three_phase_community'; },
    s => s.developerDelivery.push(s.developerDelivery[0]),
    s => s.dualCtEnergyRecovery.push(s.dualCtEnergyRecovery[0]),
    s => { s.drivers.find(d => d.id === 'stream_5000_system').pairedCount = 2; },
    s => { s.developerDelivery = []; },
  ]) {
    const s = report();
    mutate(s);
    assert.throws(() => capture(s));
  }
});

test('never bridge a skipped slot, backwards statistic or omitted group', () => {
  const { sample } = fixture();
  const rows = [0, 1, 3, 4, 5].map(sample);
  rows[1].coverage.ct.direct = 25;
  rows[2].coverage.ct.direct = 30;
  rows[2].coverage.micro = null;
  rows[3].coverage.battery.paired++; // Partition totals no longer reconcile.
  const r = coverageReport(start, rows);
  assert.equal(r.groups.ct.resets, 1);
  assert.equal(r.groups.ct.counts.direct, 25);
  assert.equal(r.groups.ct.compared, 2);
  assert.equal(r.groups.micro.missing, 1);
  assert.equal(r.groups.micro.compared, 2);
  assert.equal(r.groups.battery.missing, 1);
  assert.equal(r.groups.battery.compared, 1);
  assert.equal(r.missedThroughLatest, 1);
  assert.equal(r.observations, 5);
  assert.equal(r.elapsedMinutes, 5);
});

test('48 hours have 2881 observations and 2880 intervals without granting hardware acceptance', () => {
  const { sample } = fixture();
  const first = sample(0);
  const samples = Array.from({ length: 2881 }, (_, slot) => at(slot, first.coverage));
  const result = coverageReport(start, samples);
  assert.equal(result.observations, 2881);
  assert.equal(result.plannedObservations, 2881);
  assert.equal(result.groups.battery.compared, 2880);
  assert.equal(result.elapsedMinutes, 2880);
  assert.equal(result.plannedMinutes, 2880);
  assert.equal(result.missedThroughLatest, 0);
  assert.equal(result.pass, undefined);
  for (const bad of [[], [sample(1)], [first, first], [first, sample(2881)], [first, sample(2), sample(1)],
    [first, at(1, { ...first.coverage, version: '2.17.0' })]]) {
    assert.throws(() => coverageReport(start, bad));
  }
});

test('invalid or unqualified tile evidence stays unverified across both support projections', () => {
  const { report } = fixture();
  const row = report().dualCtEnergyRecovery[0];
  for (const publication of [null, { ...direct, matchesTile: false }, { ...direct, source: 'PRIVATE' },
    { ...direct, source: 'net_only' }, { ...direct, source: 'relay' }]) {
    const projected = dualCtEnergyRecoverySnapshot({ ...row, publication, powerCoverage: { ...row.powerCoverage, direct: -1 } });
    assert.equal(projected.condition, 'unverified');
    assert.equal(dualCtEnergyRecoverySnapshot(projected).condition, 'unverified');
    assert.equal(projected.powerCoverage, undefined);
    assert.doesNotMatch(JSON.stringify(projected), /PRIVATE/);
  }
  const three = dualCtEnergyRecoverySnapshot({ ...row, mode: 'three_phase_community' });
  assert.equal(three.publication, undefined);
  assert.equal(three.powerCoverage, undefined);
});

test('absent optional statistics leave a visible hole without losing the other groups', () => {
  const { report, sample } = fixture();
  const support = report();
  const battery = support.drivers.find(d => d.id === 'stream_5000_system');
  battery.batteryReliability = []; // Local session interrupted.
  delete support.developerDelivery[0].coverage;
  const middle = capture(support);
  assert.equal(middle.battery, null);
  assert.equal(middle.micro, null);
  const r = coverageReport(start, [sample(0), at(1, middle), sample(2)]);
  assert.equal(r.incompleteEvidence, 1);
  assert.equal(r.groups.micro.missing, 1);
  assert.equal(r.groups.battery.compared, 0);
  assert.equal(r.groups.ct.compared, 2);
  battery.batteryReliability = [{ deviceIndex: 0 }, { deviceIndex: 1 }];
  assert.throws(() => capture(support));
});

test('unknown tile state or a clock reversal cannot invent a Dual CT recovery', () => {
  const feed = new DualCtSinglePhaseFeed();
  feed.observeTile(start, true, true, direct);
  feed.observeTile(start + 1000, undefined, undefined);
  feed.observeTile(start + 2000, true, true, direct);
  feed.observeTile(start + 2000, false, false);
  assert.equal(feed.powerCoverage().unknown, 1);
  assert.equal(feed.powerCoverage().interruptions, 0);
  assert.equal(feed.powerCoverage().recoveries, 0);
  feed.observeTile(start + 3000, true, false);
  feed.observeTile(start - 1000, true, true, direct);
  assert.equal(feed.powerCoverage().interruptions, 1);
  assert.equal(feed.powerCoverage().recoveries, 0);
});

test('Dual CT counts a gap once at onset without assigning a later reason to earlier ticks', () => {
  const { feed, sample } = fixture();
  const base = sample(0);
  const net = { source: 'net_only', matchesTile: false };
  feed.observeTile(start, true, true, direct);
  feed.observeTile(start + 1000, true, false, net);
  feed.observeTile(start + 2000, false, false, undefined, 'sample_expired');
  feed.observeTile(start + 3000, true, true, direct);
  feed.observeTile(start + 4000, false, false, undefined, 'sample_expired');
  feed.observeTile(start + 5000, true, true, direct);
  feed.observeTile(start + 6000, true, true, undefined, 'PRIVATE');
  feed.observeTile(start + 7000, true, true, direct);
  const end = sample(1);
  const { counts } = coverageReport(start, [base, end]).groups.ct;
  assert.equal(counts.interruptions, 3);
  assert.equal(counts.recoveries, 3);
  assert.equal(counts.netOnlyStarts, 1);
  assert.equal(counts.expiredStarts, 1);
  assert.equal(counts.otherStarts, 1);
  assert.doesNotMatch(JSON.stringify(end), /PRIVATE/);
});

test('supplement flags impossible generation, gap and comparison statistics without bridging them', () => {
  const { sample } = fixture();
  const invalid = sample(1);
  invalid.coverage.micro.energyAdvances = 1;
  invalid.coverage.ct.netOnlyStarts = 1;
  invalid.coverage.battery.difference500NextUnder100 = 1;
  const report = coverageReport(start, [sample(0), invalid, sample(2)]);
  assert.equal(report.incompleteEvidence, 1);
  for (const group of Object.values(report.groups)) {
    assert.equal(group.compared, 0);
    assert.equal(group.missing, 1);
  }
});

test('the daylight comparison flags a flat external counter without equating SDK acknowledgement with growth', () => {
  const { sample } = fixture();
  const rows = [0, 1, 2].map(sample);
  for (const [i, row] of rows.entries()) Object.assign(row.coverage.micro, {
    positiveReports: i + 1, intervals: i, energyAdvances: i, wholeWhAdvances: i, coveredMs: i * 60000,
    projectionAttempts: i, projectionConfirmed: i,
  });
  const status = () => coverageReport(start, rows).microCounter;
  assert.equal(status(), 'unobserved');
  for (const row of rows) row.microKWh = 12.345678;
  assert.equal(status(), 'flat_with_progress');
  assert.doesNotMatch(JSON.stringify(coverageReport(start, rows)), /12\.345678/);
  assert.equal(coverageReport(start, rows.slice(0, 2)).microCounter, 'flat');
  rows[2].microKWh += 0.001;
  assert.equal(status(), 'advanced');
  rows[1].microKWh = 0;
  assert.equal(status(), 'decrease');
  rows[1].microKWh = null;
  assert.equal(status(), 'incomplete');
  rows[1].microKWh = rows[0].microKWh;
  rows[1].coverage.micro.readOnly = true;
  assert.equal(status(), 'protected');
  rows[1].coverage.micro.readOnly = false;
  rows[2].microKWh = rows[0].microKWh;
  assert.equal(coverageReport(start, [rows[0], rows[2]]).microCounter, 'incomplete');
  rows[2].coverage.micro = rows[0].coverage.micro;
  assert.equal(status(), 'incomplete');
});

test('a gap does not hide a battery statistics reset or create a paired comparison', () => {
  const { sample, health } = fixture();
  health.update(start, true, true);
  const rows = [sample(0), sample(1), sample(2), fixture().sample(3)];
  rows[1].coverage.battery = rows[2].coverage.battery = null;
  const result = coverageReport(start, rows).groups.battery;
  assert.equal(result.missing, 2);
  assert.equal(result.resets, 1);
  assert.equal(result.compared, 0);
  health.update(start + 10000, true, true);
  rows[3] = sample(3);
  const clean = coverageReport(start, rows).groups.battery;
  assert.equal(clean.resets, 0);
  assert.equal(clean.counts.healthy, 0);
});

test('decrease across a blank micro sample takes precedence over incomplete evidence', () => {
  const { sample } = fixture();
  const rows = [3, null, 2].map((microKWh, i) => ({ ...sample(i), microKWh }));
  assert.equal(coverageReport(start, rows).microCounter, 'decrease');
  rows[2].microKWh = 4;
  assert.equal(coverageReport(start, rows).microCounter, 'incomplete');
});

test('impossible micro coverage statistics are missing, never accepted progress', () => {
  const { sample } = fixture();
  for (const key of ['roundedReadbacks', 'subWattReports', 'singleChannelIntervals']) {
    const row = sample(1);
    row.coverage.micro[key] = 1;
    assert.equal(coverageReport(start, [sample(0), row]).groups.micro.missing, 1);
  }
});

test('micro sparse reason counts are a complete partition and exclude raw measurements', () => {
  const { micro, sample } = fixture();
  const receipt = receivedAt => ({source:'mqtt',sourceSn:'PRIVATE_SOURCE',receivedAt,
    mqttDelivery:{isCurrent:()=>true,connectionEpoch:1}});
  const first = sample(0);
  micro.partial(receipt(500), 0, 0, undefined, true);
  micro.complete(receipt(1000), 0, 0, 39.75, 0, false, true);
  micro.partial(receipt(2000), 1000, 0, undefined, true);
  micro.partial(receipt(3000), 1000, undefined, 20, true);
  micro.partial(receipt(4000), 1000, undefined, undefined, false, true);
  micro.partial(receipt(5000), 1000, 8, undefined, true);
  const last = sample(1);
  const log = coverageReport(start,[first,last]).groups.micro;
  assert.equal(log.missing,0);
  assert.equal(log.counts.partialReports,5);
  assert.equal(log.counts.directPositivePartials,2);
  assert.equal(log.counts.directZeroPartials,2);
  assert.equal(log.counts.componentOnlyPartials,1);
  for (const key of ['partialNoAnchor','inactiveZeroReports','singleChannelReports','componentBreaks','partialConflict']) {
    assert.equal(log.counts[key],1);
  }
  assert.doesNotMatch(JSON.stringify(last.coverage.micro),/PRIVATE_SOURCE|39\.75|watts|sourceSn/);
  last.coverage.micro.inactiveZeroReports++;
  assert.equal(coverageReport(start,[first,last]).groups.micro.missing,1);
});

function daylightFixture() {
  const { sample } = fixture();
  const rows = Array.from({ length: 31 }, (_, i) => {
    const row = sample(i + 8);
    const m = row.coverage.micro;
    m.positiveReports = 4 + i;
    m.intervals = m.energyAdvances = m.projectionAttempts = m.projectionConfirmed = i;
    m.coveredMs = 60000 * i;
    return { ...row, slot: i + 8, version: row.coverage.version, checkpointFailures: 0,
      definitionsMatch: true, microAvailable: true, microKWh: i === 30 ? 12.345 : 12.333 };
  });
  const native = { driver: 'stream_micro', sameInverter: true, samePeriod: true, stepWh: 1,
    start: { at: rows[0].at, kWh: 0.06 }, end: { at: rows[30].at, kWh: 0.074 } };
  return { rows, native };
}

test('individual daylight comparison uses differences, excludes unrelated battery resets and reports no automatic pass', () => {
  const { rows, native } = daylightFixture();
  rows[10].coverage.battery = null;
  rows[0].coverage.micro.awaitingConfirmation = true;
  rows[1].solarW = [9900, 9900, 9900, 9900];
  const report = compareMicroDaylight(rows, native);
  assert.equal(report.status, 'compared');
  assert.equal(report.pendingAtStart, true);
  assert.equal(report.counts.positiveReports, 30);
  assert.equal(report.counts.coveredMs, 1800000);
  assert.deepEqual([report.homeyWh, report.nativeWh, report.differenceWh], [12, 14, -2]);
  assert.doesNotMatch(JSON.stringify(report), /9900|12\.345|0\.074/);
  rows[30].microKWh = rows[0].microKWh;
  assert.equal(compareMicroDaylight(rows, native).differenceWh, -14);
});

test('an advancing meter cannot hide an incomplete inverter window', () => {
  for (const [reason, change] of [
    ['sample_count', r => r.splice(15, 1)],
    ['incompatible_report', r => { r[1].version = '2.17.3'; }],
    ['timing', r => { r[19].at += 10001; }],
    ['timing', r => { r[10].slot++; }],
    ['missing_meter', r => { r[4].microKWh = null; }],
    ['counter_decrease', r => { r[9].microKWh--; }],
    ['inverter_unverified', r => { r[16].microAvailable = false; }],
    ['inverter_unverified', r => { r[16].coverage.generation = 'expired_after_generation'; }],
    ['inverter_unverified', r => { r[20].coverage.micro.readOnly = true; }],
    ['inverter_unverified', r => { r[21].definitionsMatch = false; }],
    ['checkpoint_failure', r => { r[8].checkpointFailures++; }],
    ['diagnostic_reset', r => { r[5].coverage.micro.coveredMs = 0; }],
    ['write_unverified', r => { r[30].coverage.micro.projectionConfirmed--; }],
  ]) {
    const { rows, native } = daylightFixture();
    change(rows);
    assert.deepEqual(compareMicroDaylight(rows, native), {status:'incomplete', reason});
  }
});

test('daylight comparison needs meaningful generation and an aligned, resolvable native counter on the same inverter', () => {
  for (const [reason, change] of [
    ['insufficient_generation', (n,r) => r.forEach(p => { p.coverage.micro.subWattReports = p.coverage.micro.positiveReports; })],
    ['native_scope', n => { n.driver = 'stream_5000_solar'; }],
    ['native_scope', n => { n.sameInverter = false; }],
    ['native_scope', n => { n.samePeriod = false; }],
    ['native_endpoint', n => { n.end.at -= 10001; }],
    ['native_endpoint', n => { n.start.kWh = null; }],
    ['native_decrease', n => { n.end.kWh = 0; }],
    ['native_resolution', n => { n.stepWh = 14; }],
    ['native_resolution', n => { n.stepWh = NaN; }],
  ]) {
    const { rows, native } = daylightFixture();
    change(native, rows);
    const result = compareMicroDaylight(rows, native);
    assert.equal(result.status, 'unresolved');
    assert.equal(result.reason, reason);
    assert.equal(result.homeyWh, 12);
    assert.equal(result.differenceWh, undefined);
  }
});
