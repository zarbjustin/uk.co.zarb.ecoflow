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
function fixture(timing) {
  const pair = new PairStudy();
  const health = new BatteryHealth();
  const feed = new DualCtSinglePhaseFeed();
  const micro = new MicroGenerationCoverage();
  const devices = {
    stream_5000_system: [{ getLocalRecovery: () => timing && ({ ...timing.recovery(), ...health.recovery(), private: 'PRIVATE' }),
      getBatteryReliability: () => ({ ...health.snapshot(), ...pair.snapshot(), deliverySession: 0, monitorSession: 0 }) }],
    stream_micro: [{
      getData: () => ({ sn: 'PRIVATE_MICRO' }), generationStatus: () => 'partial',
      getMicroCoverage: () => micro.snapshot(false, 0),
    }],
    smartmeter_dual_ct_energy: [{ getDualCtEnergyDiagnostics: () => ({
      mode: 'single_phase', active: true, availability: true, numericPower: true,
      publication: direct, linkedPowerStatus: 'direct_ct1_active', powerCoverage: feed.powerCoverage(), intervalCoverage: feed.intervals.snapshot(), recoveryTiming: feed.recoveryTiming(),
      feed: feed.snapshot(start + 5000), lastPowerGap: feed.lastPowerGap(start + 5000),
      linkedRelay: { monitor: { cache: 'same_meter', cacheAgeSec: 2 } },
    }) }],
  };
  const report = () => createSupportSnapshot({
    manifest: { version: require('../app.json').version }, settings: { get: () => false },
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
    s => { s.appVersion = '2.17.4'; },
    s => { s.appVersion = '2.17.5'; },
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

test('a bad first refresh, unknown state or reversed clock cannot manufacture a recovery', () => {
  const f = new DualCtSinglePhaseFeed();
  f.observeTile(start, false, false);
  f.observeTile(start + 1000, true, true, direct);
  assert.equal(f.powerCoverage().recoveries, 0);
  f.observeTile(start + 2000, true, false);
  f.observeTile(start + 3000, null, null);
  f.observeTile(start + 4000, false, false);
  f.observeTile(start + 5000, true, true, direct);
  f.observeTile(start + 6000, false, false);
  f.observeTile(start - 1000, false, false);
  f.observeTile(start, true, true, direct);
  assert.equal(f.powerCoverage().interruptions, 2);
  assert.equal(f.powerCoverage().recoveries, 0);
  assert.equal(f.powerCoverage().unresolvedGaps, 2);
});

test('time a sequence of completed Dual CT refreshes and distinguish CT1 from qualified relay recovery', () => {
  const {feed,sample} = fixture();
  const first = sample(0);
  const relay = {source:'relay',matchesTile:true};
  feed.observeTile(start, true, true, direct);
  feed.observeTile(start + 1000, true, false, { source:'net_only', matchesTile:false });
  feed.observeTile(start + 2000, false, false, undefined, 'sample_expired');
  feed.observeTile(start + 3000, true, true, relay);
  feed.observeTile(start + 3000, false, false);
  feed.observeTile(start + 4000, false, false, undefined, 'sample_expired');
  feed.observeTile(start + 5000, true, true, direct);
  const latest = sample(1);
  const g = coverageReport(start,[first,latest]).groups.ct;
  assert.equal(g.counts.recoveredDirect,1);
  assert.equal(g.counts.recoveredRelay,1);
  assert.equal(g.counts.observedRecoveryMs,3000);
  assert.equal(g.sessionMax.longestRecoveryMs,2000);
  assert.equal(g.counts.unresolvedGaps,0);
  latest.coverage.ct.recoveries++;
  assert.equal(coverageReport(start,[first,latest]).groups.ct.missing,1);
});

test('a paused refresh loop cannot claim the pause as measured outage duration', () => {
  const f = new DualCtSinglePhaseFeed();
  f.observeTile(start, true, true, direct);
  f.observeTile(start + 1000, false, false);
  f.observeTile(start + 20000, true, true, direct);
  const c=f.powerCoverage();
  assert.equal(c.interruptions,1);
  assert.equal(c.unresolvedGaps,1);
  assert.equal(c.recoveries,0);
  assert.equal(c.observedRecoveryMs,0);
});

for (const changed of ['deliverySession', 'monitorSession']) {
  test('never combine counts across a new '+changed+' even if they already caught up', () => {
    const {sample,health} = fixture();
    const first=sample(0);
    health.update(start,true,true);
    const second=sample(1);
    second.coverage.battery[changed]=1;
    health.update(start+60000,true,true);
    const last=sample(2);
    last.coverage.battery[changed]=1;
    const group=coverageReport(start,[first,second,last]).groups.battery;
    assert.equal(group.resets,1);
    assert.equal(group.sessionChanges[changed],1);
    assert.equal(group.compared,1);
    assert.equal(group.counts.healthy,1);
    assert.equal(group.counts[changed],undefined);
    second.coverage.battery=null;
    const gap=coverageReport(start,[first,second,last]).groups.battery;
    assert.equal(gap.resets,1);
    assert.equal(gap.compared,0);
  });
}

function wakeRows() {
  const rows=daylightFixture().rows.slice(0,7);
  for (const [i,row] of rows.entries()) {
    const m=row.coverage.micro;
    row.slot=i; // This window is replayed as a standalone soak starting at slot zero.
    // Two confirmed 0.4 Wh intervals at 24 W. Only the second changes
    // a meter rounded to the nearest whole Wh.
    const intervals=Math.max(0,i-4);
    m.positiveReports=[1,1,1,2,3,4,5][i];
    m.subWattReports=i<3?0:1;
    m.zeroReports=i<2?0:1;
    m.coveredMs=intervals*60000;
    m.intervals=m.energyAdvances=m.projectionAttempts=m.projectionConfirmed=intervals;
    row.coverage.generation=['expired_after_generation','partial','reported_zero','generating','partial','generating','generating'][i];
    row.solarW=[i<2?null:i===2?0:i===3?0.01:24,null,24,900];
    row.microAvailable=i>1;
    if(i===6)row.microKWh+=0.001;
  }
  return rows;
}

test('after expiry, separate a complete active PV reading, measured energy and a visible whole Wh', () => {
  const rows=wakeRows();
  const get=r=>coverageReport(r[0].at,r).microWake;
  const a=get(rows.slice(0,4));
  assert.equal(a.state,'awaiting_power');
  const b=get(rows.slice(0,5));
  assert.equal(b.state,'awaiting_interval');
  assert.equal(b.toPowerMs,240000);
  assert.equal(get(rows.slice(0,6)).state,'awaiting_meter');
  const done=get(rows);
  assert.deepEqual(done,{state:'observed',toPowerMs:240000,toIntervalMs:300000,toMeterMs:360000});
  assert.doesNotMatch(JSON.stringify(done),/PRIVATE|900|12\.33/);
});

test('no inferred wake from grid, missing observations, a rejected write or a changing diagnostic session', () => {
  for (const mutate of [
    r=>r.splice(2,1),r=>{r[2].coverage.micro=null;},r=>{r[3].microKWh=null;},
    r=>{r[4].coverage.micro.positiveReports=1;},r=>{r[6].microKWh=0;},
    r=>{r[4].definitionsMatch=false;},r=>{r[4].coverage.micro.readOnly=true;},
    r=>{r[5].coverage.micro.projectionConfirmed=0;r[5].coverage.micro.projectionFailures=1;},
    r=>{r[6].at+=11000;},
  ]) {
    const r=wakeRows();
    mutate(r);
    assert.equal(coverageReport(r[0].at,r).microWake.state,'incomplete');
  }
  const grid=wakeRows();
  grid.forEach(r=>{r.solarW[0]=null;});
  assert.equal(coverageReport(grid[0].at,grid).microWake.state,'awaiting_power');
});

test('a restored meter floor cannot count as generation and a new expiry starts its own observation',()=>{
  const r=wakeRows();
  for(const row of r.slice(1)) row.microKWh=20;
  assert.equal(coverageReport(r[0].at,r).microWake.state,'awaiting_meter');
  r[6].coverage.generation='expired_after_zero';
  r[6].microAvailable=false;
  assert.equal(coverageReport(r[0].at,r).microWake.state,'awaiting_power');
});

test('a higher displayed floor without a confirmed write cannot establish a post-wake meter advance', () => {
  const r=wakeRows();
  r[6].coverage.micro.projectionConfirmed=r[5].coverage.micro.projectionConfirmed;
  r[6].coverage.micro.projectionAttempts=r[5].coverage.micro.projectionAttempts;
  assert.equal(coverageReport(r[0].at,r).microWake.state,'awaiting_meter');
});

test('both battery session markers changing together exclude a single interval', () => {
  const {sample}=fixture();
  const a=sample(0),b=sample(1);
  b.coverage.battery.deliverySession++;
  b.coverage.battery.monitorSession++;
  const report=coverageReport(start,[a,b]).groups.battery;
  assert.equal(report.resets,1);
  assert.deepEqual(report.sessionChanges,{deliverySession:1,monitorSession:1});
  assert.equal(report.compared,0);
});

test('invalid observations cannot count as direct recovery or imply a known outage duration',()=>{
  for(const bad of [NaN,Infinity,-1,'PRIVATE',null]) {
    const f=new DualCtSinglePhaseFeed();
    f.observeTile(start,true,true,direct);
    f.observeTile(start+1000,false,false);
    f.observeTile(bad,true,true,direct);
    f.observeTile(start+2000,true,true,direct);
    assert.equal(f.powerCoverage().recoveries,0);
    assert.equal(f.powerCoverage().unresolvedGaps,1);
  }
});

// Each step represents a minute ending with an observed direct return.
// A second failure in one minute must not give that minute two votes.
function combinedTrace(sequence) {
  const {feed, health, sample}=fixture();
  const point = slot => ({...sample(slot),definitionsMatch:true,tileAgrees:true,local:true,cloud:true,solarAvailable:true});
  feed.observeTile(start,true,true,direct);
  health.update(start,true,true);
  const rows=[point(0)];
  for(const [index,flags] of sequence.entries()){
    const time=start+60000*index;
    const slot=index+1;
    if(!flags.includes('meter'))feed.observeTile(time+1000,true,true,direct);
    if(flags.includes('meter')){
      feed.observeTile(time+1000,false,false);
      feed.observeTile(time+2000,true,true,direct);
    }
    if(flags.includes('timeout')){
      health.update(time+20000,false,false,'timeout','closing');
      if(flags.includes('twice'))health.update(time+40000,false,false,'timeout','main');
    } else health.update(time+20000,true,true);
    for(let ms=3000;ms<=60000;ms+=1000) {
      if(flags.includes('delay') && ms>=10000 && ms<15000)continue;
      feed.observeTile(time+ms,true,true,direct);
    }
    rows.push(point(slot));
  }
  return rows;
}

test('minute overlap distinguishes a joint interruption, single failures and neither, with separate snapshot counts',()=>{
  const rows=combinedTrace(['timeout twice meter delay','meter','timeout','clean delay']);
  Object.assign(rows[1],{solarAvailable:false,local:false});
  Object.assign(rows[2],{cloud:false,local:false});
  Object.assign(rows[3],{solarAvailable:undefined,local:undefined});
  const result=coverageReport(start,rows);
  assert.deepEqual(result.overlap,{
    compared:4,both:1,timeoutOnly:1,ctOnly:1,neither:1,
    excluded:{timing:0,scope:0,continuity:0,activity:0},
    delayedRefreshIntervals:2,delayedWithBoth:1,
    solarChecks:3,solarUnavailable:1,solarUnavailableWithBoth:1,
    sourceChecks:3,cloudOnly:1,neitherSource:1,
  });
  assert.equal(result.groups.battery.counts.timeoutFailures,3);
  assert.equal(result.groups.battery.counts.timeoutMain,1);
  assert.equal(result.groups.battery.counts.timeoutClosing,2);
  assert.equal(result.groups.ct.counts.interruptions,2);
  assert.equal(result.pass,undefined);
});

test('comparison omits both edges of missing evidence without silently treating either interval as clean',()=>{
  for(const changed of ['battery','ct']){
    const rows=combinedTrace(['timeout meter','timeout meter','clean']);
    rows[1].coverage[changed]=null;
    const obs=coverageReport(start,rows).overlap;
    assert.equal(obs.compared,1);
    assert.equal(obs.neither,1);
    assert.equal(obs.both,0);
    assert.equal(obs.excluded.continuity,2);
  }
});

test('scope, clock breaks, session replacement, late slots and stalled counters cannot inflate joint coverage',()=>{
  for(const [reason,mutate] of [
    ['continuity', r=>r.coverage.battery.deliverySession++],
    ['continuity', r=>r.coverage.battery.monitorSession++],
    ['activity', r=>r.coverage.battery.clockBreaks++],
    ['activity', r=>r.coverage.ct.clockBreaks++],
    ['activity', r=>r.coverage.ct.unknown++],
    ['scope', r=>{r.definitionsMatch=false;}],
    ['scope', r=>{delete r.tileAgrees;}],
    ['timing', r=>{r.at+=10001;}],
    ['timing', r=>{r.at+=60000;}],
  ]){
    const rows=combinedTrace(['meter timeout']);
    mutate(rows[1]);
    const study=coverageReport(start,rows).overlap;
    assert.equal(study.compared,0,reason);
    assert.equal(study.excluded[reason],1,reason);
    assert.equal(study.sourceChecks,0);
  }
  for(const name of ['ct','battery']){
    const rows=combinedTrace(['meter timeout']);
    rows[1].coverage[name]=rows[0].coverage[name];
    assert.equal(coverageReport(start,rows).overlap.excluded.activity,1);
  }
});

test('contradictory timeout and opposing directions partitions are excluded from the reliability report',()=>{
  for(const key of ['timeoutFailures','timeoutMain','oppositeAfterStep','oppositePersistedNext']){
    const rows=combinedTrace(['meter timeout']);
    rows[1].coverage.battery[key]++;
    const r=coverageReport(start,rows);
    assert.equal(r.groups.battery.missing,1);
    assert.equal(r.overlap.compared,0);
    assert.equal(r.incompleteEvidence,1);
  }
});

test('first observation, duplicates and reversed clocks do not count as delayed meter refreshes',()=>{
  const feed=new DualCtSinglePhaseFeed();
  for(const dt of [0,0,2500,5001,5001,4999])feed.observeTile(start+dt,true,true,direct);
  const c=feed.powerCoverage();
  assert.equal(c.delayedRefreshes,1);
  assert.equal(c.clockBreaks,1);
  assert.equal(c.interruptions,0);
  assert.equal(c.recoveries,0);
});

test('a changing reader cannot make a shared interruption, even when all its counts increased',()=>{
  const rows=combinedTrace(['meter timeout','meter timeout']);
  rows[1].coverage.battery.monitorSession++;
  rows[2].coverage.battery.monitorSession++;
  const summary=coverageReport(start,rows);
  assert.equal(summary.overlap.both,1);
  assert.equal(summary.overlap.excluded.continuity,1);
  assert.equal(summary.groups.ct.counts.interruptions,2);
  assert.equal(summary.groups.battery.counts.timeoutFailures,1);
  assert.equal(summary.groups.battery.sessionChanges.monitorSession,1);
});

test('candidate supplement checks the real manifest version and rejects mixed observations',()=>{
  const v=require('../.homeycompose/app.json').version;
  const {report}=fixture();
  assert.equal(capture(report()).version,v);
  assert.equal(v,require('../package.json').version);
  for(const appVersion of ['2.17.6','2.18.0','2.20.0',v+'-extra',undefined]){
    assert.throws(()=>capture({...report(),appVersion}),/version/);
  }
});

test('the first fresh inverter generation anchors one fixed comparison even if the middle is missing',()=>{
  const {firstMicroDaylight}=require('../scripts/stream-reliability-soak.cjs');
  const {rows,native}=daylightFixture();
  const before=structuredClone(rows[0]);
  before.slot--;before.at-=60000;
  before.coverage.micro.positiveReports--;
  before.coverage.generation='expired_after_generation';
  rows[0].solarW=[250];
  const all=[before,...rows];
  assert.equal(firstMicroDaylight([before]).status,'awaiting_generation');
  assert.equal(firstMicroDaylight(all.slice(0,12)).status,'observing');
  const r=firstMicroDaylight(all,native);
  assert.equal(r.status,'compared');
  assert.equal(r.startSlot,rows[0].slot);
  assert.equal(r.differenceWh,-2);
  assert.equal(r.coverage,'matched_duration');
  assert.equal(firstMicroDaylight(all).reason,'native_scope');
  rows[16].microAvailable=false;
  assert.equal(firstMicroDaylight(all,native).reason,'inverter_unverified');
});
test('cached watts and sub-watt reports cannot start a daylight comparison',()=>{
  const {firstMicroDaylight}=require('../scripts/stream-reliability-soak.cjs');
  const {rows}=daylightFixture();
  for(const r of rows) {
    r.solarW=[200];r.coverage.micro.subWattReports=r.coverage.micro.positiveReports;
  }
  assert.equal(firstMicroDaylight(rows).status,'awaiting_generation');
  rows[10].version='2.20.0';
  assert.equal(firstMicroDaylight(rows).status,'incomplete');
});
test('daylight comparison preserves zero coverage, partial coverage and unmatched native duration as separate facts',()=>{
  const {rows,native}=daylightFixture();
  for(const [i,r] of rows.entries())r.coverage.micro.coveredMs=i*30000;
  assert.equal(compareMicroDaylight(rows,native).coverage,'partial');
  native.start.at+=9000;native.end.at-=9000;
  assert.equal(compareMicroDaylight(rows,native).reason,'native_duration');
  for(const r of rows)r.coverage.micro.coveredMs=0;
  assert.equal(compareMicroDaylight(rows,native).reason,'missing_coverage');
});

function completePowerEvidence() {
  const support = fixture().report();
  const d = support.drivers.find(x => x.id === 'stream_5000_system');
  d.readingFreshness = [{deviceIndex:0,readings:{measure_power:{applicationStatus:'applied',ageSec:2,stale:false}}}];
  support.smartMeters = [{deviceIndex:0,evidence:{activeGrid:{source:'direct_meter',ageSec:0,stale:false,value:0}}}];
  support.developerDelivery[0].generationStatus = 'reported_zero';
  support.developerDelivery.push({driverId:'stream_5000_solar',deviceIndex:0,listenerRegistered:true,
    sourceCheckAgeSec:60,lastPvAgeSec:0});
  return support;
}

test('power evidence needs the correct source, a current receipt and an applied reading where available', () => {
  const s = completePowerEvidence();
  const ok = capture(s).recentPower;
  assert.deepEqual(ok, {smartmeter_dual_ct_energy:true,stream_5000_system:true,
    stream_5000_solar:true,stream_micro:true,smartmeter:true});
  s.dualCtEnergyRecovery[0].publication.receiptAgeMs = 5000;
  s.drivers.find(d => d.id === 'stream_5000_system').readingFreshness[0].readings.measure_power.applicationStatus = 'write_failed';
  s.developerDelivery[1].lastPvAgeSec = 180;
  s.developerDelivery[0].generationStatus = 'partial';
  s.smartMeters[0].evidence.activeGrid.ageSec = -1;
  assert.deepEqual(Object.values(capture(s).recentPower), [false,false,false,null,null]);
  s.developerDelivery.push(s.developerDelivery[1]);
  s.smartMeters.push(s.smartMeters[0]);
  const ambiguous = capture(s).recentPower;
  assert.equal(ambiguous.stream_5000_solar,null);
  assert.equal(ambiguous.smartmeter,null);
});

test('soak distinguishes a quiet cumulative counter from an unavailable device or a stale power feed', () => {
  const normal = capture(completePowerEvidence());
  const normalRow = (slot,change={}) => ({...at(slot,normal),counters:[0,1,2,3,4,5,6,7],
    definitionsMatch:true,solarAvailable:true,ctAvailable:true,systemAvailable:true,microAvailable:true,...change});
  const partial = normalRow(1,{microAvailable:false});
  partial.counters[2] = null;
  partial.counters[5] = null;
  partial.counters[7] = null;
  const restored = normalRow(2,{microAvailable:false,coverage:{...normal,recentPower:{...normal.recentPower,stream_micro:false}}});
  restored.counters[7] = 0;
  const summary = coverageReport(start, [normalRow(0),partial,restored,normalRow(3)]).counterHealth;
  assert.equal(summary.stream_5000_system.missing,1);
  assert.equal(summary.stream_5000_system.restored,1);
  assert.equal(summary.stream_5000_system.returnWithRecentPower,1);
  assert.equal(summary.stream_micro.restored,1);
  assert.equal(summary.stream_micro.visibleWhileUnavailable,1);
  assert.equal(summary.stream_micro.returnWithRecentPower,0);
  assert.equal(summary.stream_micro.recentPowerReturns,1);
  assert.equal(summary.smartmeter.belowHigh,1);
  assert.equal(summary.smartmeter.restored,0);
  assert.equal(summary.smartmeter_dual_ct_energy.missing,0);
  assert.equal(summary.smartmeter_dual_ct_energy.belowHigh,0);
  assert.equal(summary.stream_5000_solar.visible,4);
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE|serial|meter_power|timestamp/i);
});

test('no recovery credit across missed minutes, failed reads, changed definitions or legacy rows lacking evidence', () => {
  const now = capture(completePowerEvidence());
  const sample = (slot,patch={}) => ({...at(slot,now),counters:Array(8).fill(9),definitionsMatch:true,...patch});
  const blank = sample(1,{counters:Array(8).fill(null)});
  for (const bad of [null, {definitionsMatch:false}, {readFailed:true,counters:null}]) {
    const rows = [sample(0),blank];
    if (bad) rows.push(sample(2,bad));
    rows.push(sample(3));
    const m = coverageReport(start,rows).counterHealth.stream_micro;
    assert.equal(m.restored,0);
    assert.equal(m.missing,1);
  }
  const legacy = sample(2,{coverage:{...now,recentPower:undefined}});
  const solar = coverageReport(start,[sample(0),blank,legacy]).counterHealth.stream_5000_solar;
  assert.equal(solar.restored,1);
  assert.equal(solar.returnWithRecentPower,0);
  assert.equal(solar.unknownPower,1);
  assert.throws(()=>coverageReport(start,[sample(0),sample(1,{counters:[1,2]})]), /counter shape/);
});

test('counter health keeps a drop visible with a missing sibling, and cannot join different runtime versions', () => {
  const power = capture(completePowerEvidence());
  const good = {...at(0,power), version:power.version, definitionsMatch:true, counters:Array(8).fill(8)};
  const after = {...good, ...at(1,power), counters:[null,0,8,8,8,8,8,8]};
  const back = {...good, ...at(2,power)};
  const ct = coverageReport(start,[good,after,back]).counterHealth.smartmeter_dual_ct_energy;
  assert.equal(ct.missing,1);
  assert.equal(ct.belowHigh,1);
  assert.equal(ct.restored,1);
  assert.throws(() => coverageReport(start,[good,{...after,version:'different'}]), /version/);
  assert.throws(() => coverageReport(start,[good,{...after,readFailed:true}]), /inconsistent read/);
});

function recoverySeries() {
  const { LinkedPollTiming } = require('../.homeybuild/lib/linkedPollTiming');
  const timing = new LinkedPollTiming();
  const { health, sample } = fixture(timing);
  const row = slot => ({ ...sample(slot), definitionsMatch: true, checkpointFailures: 0 });
  let now = 10000;
  function poll(timeout) {
    timing.begin('main')(undefined, timeout, timeout);
    if (timeout) timing.recordFallback(() => ({ power: 'cloud', soc: 'none' }));
    health.update(now, !timeout, !timeout, timeout ? 'timeout' : undefined, 'main');
    now += 10000;
  }
  poll(false);
  poll(true);
  poll(false);
  const first = row(0); // A completed gap in the baseline must not count.
  poll(true);
  poll(true);
  const second = row(1);
  poll(true);
  poll(false);
  const third = row(2);
  poll(false);
  const fourth = row(3);
  return [first, second, third, fourth];
}

test('support to soak uses adjacent histogram differences, excluding pre-soak history', () => {
  const all = recoverySeries();
  assert.doesNotMatch(JSON.stringify(all), /PRIVATE/);
  const result = coverageReport(start, all).recovery;
  assert.equal(result.observed, 3);
  assert.equal(result.main.total, 5);
  assert.equal(result.timeouts.main, 3);
  assert.equal(result.powerFallback.cloud, 3);
  assert.equal(result.socFallback.none, 3);
  assert.deepEqual(result.power, { total: 1, p50UpperMs: 30000, p95UpperMs: 30000 });
  assert.deepEqual(result.soc, result.power);
  assert.deepEqual(result.clusters, { starts: 1, minutes: 2, longestMinutes: 2, repeatedInMinute: 1 });
});

test('supplement excludes both sides of failed reads, clock breaks, scope drift and malformed timing', () => {
  for (const change of [
    r => { r.definitionsMatch = false; }, r => { r.readFailed = true; }, r => { r.checkpointFailures = 1; },
    r => { r.at += 11000; }, r => { r.coverage.recovery = null; },
    r => { r.sameGroup=false; },
    r => { r.coverage.recovery.main.bins[0] = -1; }, r => { r.coverage.battery.monitorSession++; },
    r => { r.coverage.battery.clockBreaks++; }, r => { r.coverage.recovery.socFallback.none = 0; },
    r => { r.coverage.recovery.power.maximum = 70000; },
  ]) {
    const all = recoverySeries();
    change(all[1]);
    const report = coverageReport(start, all).recovery;
    assert.equal(report.excluded, 2);
    assert.equal(report.observed, 1);
    assert.equal(report.power.total, 0);
    assert.equal(report.clusters.minutes, 0);
  }
  const [first, , third] = recoverySeries();
  assert.equal(coverageReport(start, [first, third]).recovery.observed, 0);
});

test('Dual CT recovery time uses completed direct and relay gaps only, independently of battery telemetry', () => {
  const { feed, sample, report } = fixture();
  const row = slot => {
    const value = sample(slot);
    value.coverage.battery = null;
    return { ...value, definitionsMatch: true, tileAgrees: true };
  };
  feed.observeTile(1000, true, true, direct);
  const first = row(0);
  feed.observeTile(2000, false, false);
  feed.observeTile(3000, true, true, direct);
  feed.observeTile(4000, true, false, { source: 'net_only', matchesTile: true });
  feed.observeTile(5000, false, false);
  feed.observeTile(6000, true, true, { source: 'relay', matchesTile: true });
  const second = row(1);
  assert.deepEqual(coverageReport(start, [first, second]).ctRecovery,
    { observed: 1, total: 2, p50UpperMs: 1000, p95UpperMs: 2000 });
  const status = report().dualCtEnergyRecovery[0];
  assert.equal(dualCtEnergyRecoverySnapshot({ ...status, mode:'three_phase_community' }).recoveryTiming, undefined);
  feed.observeTile(7000, false, false);
  feed.observeTile(10000, true, true, direct);
  assert.equal(coverageReport(start, [first, second, row(2)]).ctRecovery.observed, 1);
  second.coverage.ctRecovery.bins[0] = -1;
  assert.deepEqual(coverageReport(start, [first, second]).ctRecovery, { observed: 0 });
});

test('an incomplete first daylight window detects failed rows and meter mismatches immediately',()=>{
  const {firstMicroDaylight}=require('../scripts/stream-reliability-soak.cjs');
  for(const [reason,modify] of [
    ['read_failed',r=>{r.readFailed=true;}],
    ['meter_mismatch',r=>{r.counters=Array(8).fill(0);}],
    ['timing',r=>{r.slot++;}],
    ['checkpoint_failure',r=>{r.checkpointFailures=1;}],
  ]){
    const {rows,native}=daylightFixture();
    rows[1].solarW=[20];
    modify(rows[6]);
    assert.equal(firstMicroDaylight(rows.slice(0,10)).reason,reason);
    assert.equal(compareMicroDaylight(rows,native).reason,reason);
  }
});
test('an inverter reset or cached failed baseline cannot anchor a fresh dawn',()=>{
  const {firstMicroDaylight}=require('../scripts/stream-reliability-soak.cjs');
  for(const mutate of [row=>{row.readFailed=true;},row=>{row.coverage.micro.coveredMs=65000;}]){
    const {rows}=daylightFixture();mutate(rows[0]);rows[1].solarW=[20];
    assert.equal(firstMicroDaylight(rows.slice(0,2)).status,'awaiting_generation');
  }
});
test('48 simulated hours preserve strict fallback boundaries and expose the current collector state',()=>{
  const f=fixture();
  const base=f.sample(0).coverage;
  const samples=Array.from({length:2881},(_,slot)=>({
    ...at(slot,{...base,battery:{...base.battery,healthy:slot*6,clockBreaks:Number(slot>=420)}}),
    slot,checkpointFailures:0,definitionsMatch:true,local:![8,9,41,419,2879].includes(slot),cloud:true
  }));
  const now=samples.at(-1).at;
  const r=coverageReport(start,samples,{now,worker:false,supervisor:false});
  assert.equal(r.collection.state,'ended');
  assert.equal(r.collection.needsReview,false);
  assert.equal(r.groups.battery.compared,2880);
  assert.deepEqual(r.fallback,{episodes:4,samples:5,extended:1,longest:2,recovered:3,interrupted:1,pending:0});
  const partial=coverageReport(start,samples.slice(0,42),{now,bootAt:now-2000});
  assert.equal(partial.collection.state,'reboot_since_sample');
  assert.equal(partial.collection.overdue,2838);
  assert.equal(partial.fallback.pending,1);
  const hole=coverageReport(start,samples.slice(0,42).concat(samples[43]),{now});
  assert.equal(hole.collection.missedBeforeLast,1);
  assert.equal(hole.fallback.interrupted,1);
});

test('stage and timeout subtotals must still fit their own interval, even when both endpoints are coherent',()=>{
  for (const key of ['budgetUsedBeforeMain','sharedDeadline','mainUnderHalfBudget']){
    const rows=recoverySeries();
    for(const r of rows) {
      const t=r.coverage.recovery.timeouts;
      t.sharedDeadline=0;
      t.budgetUsedBeforeMain=key==='mainUnderHalfBudget'?1:0;
    }
    rows[3].coverage.recovery.timeouts[key]++;
    const result=coverageReport(start,rows).recovery;
    assert.equal(result.excluded,1,key);
    assert.equal(result.observed,2,key);
    assert.equal(result.timeouts[key],0,key);
  }
});
test('optional time bands separate crossing intervals and count only qualified reader attempts',()=>{
  const rows=recoverySeries();
  const clock={now:rows.at(-1).at,cutAt:start+90000};
  const result=()=>coverageReport(start,rows,clock).recovery.clockBands;
  assert.deepEqual(result(),{
    before:{attempts:2,timeouts:2},across:{attempts:2,timeouts:1},after:{attempts:1,timeouts:0}
  });
  rows[1].definitionsMatch=false;
  assert.deepEqual(result(),{
    before:{attempts:0,timeouts:0},across:{attempts:0,timeouts:0},after:{attempts:1,timeouts:0}
  });
  clock.cutAt=NaN;
  assert.throws(result,/boundary/);
});

test('charge-only, mixed, discharge-only and unqualified attempt bands use two actual counter endpoints',()=>{
  const rows=recoverySeries();
  for(const [i,[c,d]] of [[10,7],[12,7],[13,8],[13,9]].entries()){
    rows[i].counters=[2,0,c,d,3,3,1,0];
  }
  const result=()=>coverageReport(start,rows).intervals;
  assert.deepEqual(result().activity.chargeOnly,{intervals:1,attempts:2,timeouts:2});
  assert.equal(result().activity.mixed.timeouts,1);
  assert.equal(result().activity.dischargeOnly.attempts,1);
  assert.equal(result().energy.stream_5000_system.rising,3);
  rows[1].counters[2]=3;
  assert.equal(result().activity.unknown.attempts,4);
  assert.equal(result().energy.stream_5000_system.belowFloor,1);
  assert.equal(result().energy.stream_5000_system.unverified,1);
  rows[2].counters[3]=null;
  assert.equal(result().activity.unknown.attempts,5);
  rows[2].slot=1;
  assert.throws(result,/slot/);
});
test('only valid per-phase deltas count, corrupt optional profiles cannot invalidate healthy battery evidence',()=>{
  const rows=recoverySeries();
  const { LinkedPollTiming }=require('../.homeybuild/lib/linkedPollTiming');
  const timing=new LinkedPollTiming();
  timing.recordRequest('grouped',1000,'timeout');
  for(const [i,row] of rows.entries()){
    if(i)timing.recordRequest('grouped',1000,i===2?'timeout':'ok');
    row.coverage.recovery.wire=timing.recovery().wire;
  }
  const result=()=>coverageReport(start,rows);
  assert.deepEqual(result().intervals.wire.grouped,{count:3,elapsedMs:3000,failed:1,exceptions:0,slow:3,timedOut:1});
  rows[1].coverage.recovery.wire.grouped.elapsedMs=1;
  assert.equal(result().intervals.wire.intervals,1);
  assert.equal(result().recovery.totalAttempts,5);
  rows[2].coverage.battery.monitorSession++;
  assert.equal(result().intervals.wire.intervals,0);
});
test('SOC application, widget outcomes, CT reconnects and unavailable PV use distinct evidence',()=>{
  const rows=recoverySeries();
  const feed=new DualCtSinglePhaseFeed();
  const { WidgetStudy }=require('../.homeybuild/lib/streamReliability');
  const diagram=new WidgetStudy();
  feed.observeTile(1000,true,true,direct);
  for(const [i,row] of rows.entries()){
    if(i===1)feed.reconnecting(2000);
    if(i===2)feed.observeTile(33000,true,true,{source:'relay',matchesTile:true});
    diagram.record('fallback',i===3?'missing':'local');
    Object.assign(row,{local:false,cloud:true,solarAvailable:false});
    Object.assign(row.coverage,{reconnect:feed.reconnectSnapshot(),diagram:diagram.snapshot(),
      appliedSoc:[true,false,null,true][i],solarListener:i!==0,generation:'waiting',
      recentPower:{stream_5000_solar:[null,true,false,null][i]}});
  }
  const r=coverageReport(start,rows).intervals;
  assert.deepEqual(r.fallbackSoc,{applied:2,notApplied:1,unknown:1});
  assert.equal(r.diagram.requests,3);
  assert.equal(r.diagram.socMissing,1);
  assert.equal(r.reconnect.elapsedMs,31000);
  assert.equal(r.reconnect.pendingSamples,1);
  assert.equal(r.generation.solarUnavailableRecent,1);
  assert.equal(r.generation.solarListenerAbsent,1);
  assert.equal(r.generation.microWaiting,4);
  assert.equal(r.generation.microGenerating,0);
  rows[1].definitionsMatch=false;
  assert.equal(coverageReport(start,rows).intervals.reconnect.relay,0);
});
test('micro counter movement and wake cannot be credited across scope drift or inconsistent accounting',()=>{
  for(const mutate of [r=>{r.definitionsMatch=false;},r=>{r.checkpointFailures=1;},
    r=>{r.sameGroup=false;},r=>{r.counters=Array(8).fill(0);}]){
    const rows=wakeRows();mutate(rows[4]);
    const result=coverageReport(rows[0].at,rows);
    assert.equal(result.microCounter,'incomplete');
    assert.equal(result.microWake.state,'incomplete');
    rows[6].microKWh=0;
    assert.equal(coverageReport(rows[0].at,rows).microCounter,'decrease');
  }
});
test('single-device applied SOC and diagram summaries are allowlisted, ambiguous reports supply no evidence',()=>{
  const {report}=fixture();
  const support=report();
  const system=support.drivers.find(d=>d.id==='stream_5000_system');
  system.readingFreshness=[{deviceIndex:0,readings:{measure_battery:{ageSec:0,applicationStatus:'applied',stale:false}}}];
  system.diagramRequests=[{deviceIndex:0,requests:1,powerLocal:0,powerFallback:1,powerMissing:0,
    socLocal:1,socFallback:0,socMissing:0,extra:'PRIVATE'}];
  assert.equal(capture(support).appliedSoc,true);
  assert.equal(capture(support).diagram.requests,1);
  assert.doesNotMatch(JSON.stringify(capture(support)),/PRIVATE/);
  system.readingFreshness[0].readings.measure_battery.stale=true;
  assert.equal(capture(support).appliedSoc,false);
  system.readingFreshness.push({});
  system.diagramRequests[0].deviceIndex=1;
  assert.equal(capture(support).appliedSoc,null);
  assert.equal(capture(support).diagram,null);
});

test('48h offline trial accounts for eight endpoints and all wire operations irrespective of time of day',()=>{
  const {LinkedPollTiming}=require('../.homeybuild/lib/linkedPollTiming');
  const timing=new LinkedPollTiming();
  const {health,sample}=fixture(timing);
  const rows=[], counters=Array(8).fill(0);
  const base=sample(0).coverage;
  for(let slot=0;slot<=2880;slot++){
    // Two days, six-hour blocks. A timed-out request is never a success.
    const block=Math.floor((slot-1)/360)%4;
    if(slot){
      for(let n=0;n<6;n++){
        const failure=slot%20===0 && n===3;
        timing.begin('main')(undefined,failure,failure);
        timing.recordRequest('grouped',failure?7000:45,failure?'timeout':'ok');
        if(failure) timing.recordFallback(()=>({power:'cloud',soc:'app'}));
        health.update(start+(slot-1)*60000+n*10000,!failure,!failure,failure?'timeout':undefined,'main');
      }
      if(block===0||block===2)counters[2]++;
      if(block===1||block===2)counters[3]++;
      counters[slot%2]++;
      counters[6+slot%2]++;
      if(block===1){counters[4]++;counters[5]++;}
    }
    const recovery={...timing.recovery(),...health.recovery()};
    const battery={...base.battery,...health.snapshot()};
    rows.push({...at(slot,{...base,recovery,battery}),slot,definitionsMatch:true,checkpointFailures:0,
      counters:[...counters],microKWh:counters[5],local:true,cloud:true});
  }
  const result=coverageReport(start,rows);
  const {activity,energy,wire}=result.intervals;
  assert.equal(result.recovery.totalAttempts,17280);
  assert.equal(wire.grouped.count,17280);
  assert.equal(wire.grouped.timedOut,144);
  for(const key of ['chargeOnly','dischargeOnly','mixed','flat']){
    assert.deepEqual(activity[key],{intervals:720,attempts:4320,timeouts:36});
  }
  assert.equal(activity.unknown.attempts,0);
  assert.equal(energy.stream_5000_system.rising,2160);
  assert.equal(energy.stream_5000_solar.rising,720);
  assert.equal(energy.stream_micro.rising,720);
  assert.equal(energy.smartmeter_dual_ct_energy.rising,2880);
  assert.equal(energy.smartmeter.rising,2880);
  for(const e of Object.values(energy))assert.equal(e.flat+e.rising,2880);
});

test('the future soak separates displayed availability from single-phase accounting over the support boundary',t=>{
  let now=start;
  t.mock.method(Date,'now',()=>now);
  const {feed,report}=fixture();
  const sample=slot=>{
    const support=report();
    support.dualCtEnergyRecovery[0].intervalCoverage.secret='DO_NOT_FORWARD';
    const point=capture(support);
    assert.doesNotMatch(JSON.stringify(point),/DO_NOT_FORWARD/);
    return {...at(slot,point),definitionsMatch:true,checkpointFailures:0,counters:[1,0,1,0,1,1,0,0]};
  };
  feed.observeTile(now,true,true,direct);
  feed.outcome('anchor',now);
  const a=sample(0);
  for(let i=1;i<=60;i++){
    now+=1000;
    feed.observeTile(now,true,true,i<10?{source:'relay',matchesTile:true}:direct);
    if(i===5)feed.outcome('delivery_gap',now);
    if(i===10)feed.outcome('anchor',now);
    if(i>10)feed.outcome('eligible_interval',now,1000);
  }
  const b=sample(1);
  const r=coverageReport(start,[a,b]);
  assert.equal(r.intervals.accounting.coveredMs,50000);
  assert.equal(r.intervals.accounting.uncoveredMs,10000);
  assert.equal(r.intervals.accounting.deliveryGaps,1);
  assert.equal(r.groups.ct.counts.relay,9);
  assert.equal(r.groups.ct.counts.unavailable,0);
  assert.equal(r.intervals.accounting.tailMs,0);
});

test('daylight cannot compare across changed observation groups or an explicitly mismatched native date',()=>{
  const { rows, native }=daylightFixture();
  rows[12].sameGroup=false;
  assert.equal(compareMicroDaylight(rows,native).reason,'source_changed');
  rows[12].sameGroup=true;
  rows[12].readFailed='false';
  assert.equal(compareMicroDaylight(rows,native).reason,'read_failed');
  rows[12].readFailed=false;
  assert.equal(compareMicroDaylight(rows,native).status,'compared');
});

test('no overnight reset of a daily microinverter register is inferred from two increasing values',()=>{
  const { rows, native }=daylightFixture();
  const beginning=Date.parse('2026-12-30T23:50Z');
  rows.forEach((r,i)=>{r.at=beginning+60000*i;});
  native.start.at=rows[0].at;native.end.at=rows.at(-1).at;
  native.period='daily';native.timeZone='Europe/London';
  assert.equal(compareMicroDaylight(rows,native).reason,'native_day_boundary');
  native.period='lifetime';
  assert.equal(compareMicroDaylight(rows,native).status,'compared');
});

test('counter recovery cannot cross a failed checkpoint, changed group or an out-of-window poll',()=>{
  const base=capture(completePowerEvidence());
  const make=(i,patch={})=>({...at(i,base),definitionsMatch:true,checkpointFailures:0,
    counters:Array(8).fill(3),...patch});
  for(const bad of [{sameGroup:false},{checkpointFailures:1},{at:start+2*60000+15000}]){
    const samples=[make(0),make(1,{counters:Array(8).fill(null)}),make(2,bad),make(3)];
    const view=coverageReport(start,samples).counterHealth;
    for(const role of Object.values(view))assert.equal(role.restored,0);
  }
  const other=make(1,{sameGroup:false,counters:Array(8).fill(500)});
  assert.equal(coverageReport(start,[make(0),other,make(2)]).counterHealth.stream_5000_system.belowHigh,0);
  const lower=make(2,{checkpointFailures:1,counters:Array(8).fill(2)});
  assert.equal(coverageReport(start,[make(0),other,lower]).counterHealth.stream_5000_system.belowHigh,1);
});

test('48 simulated hours reconcile import, export and missing time at minute boundaries without filling any gap',()=>{
  const { DualCtIntervalCoverage }=require('../.homeybuild/lib/dualCtIntervalCoverage');
  const { dualCtPowerIntervalWh }=require('../.homeybuild/lib/dualCtPowerInterval');
  const meter=new DualCtIntervalCoverage();
  const {feed,sample}=fixture();
  feed.observeTile(start,true,true,direct);
  const base=sample(0).coverage;
  const rows=[];
  let imp=0,exp=0;
  // 3.6 kW in either direction is exactly 1 Wh per second.
  // At the reversal the socket changes, so neither adjacent second is counted.
  for(let sec=0;sec<=172800;sec++){
    const now=start+sec*1000;
    if([0,607,86401,120120].includes(sec)) meter.record('anchor',now,0);
    else if(sec===86400) meter.record('connection_changed',now,0);
    else if(sec===605) meter.record('delivery_gap',now,0);
    else if(!(sec>600 && sec<607) && !(sec>120000 && sec<120120)){
      const watts=sec<86400?3600:-3600;
      const interval=dualCtPowerIntervalWh(watts,watts,1000);
      imp+=interval.importedWh;
      exp+=interval.exportedWh;
      meter.record('eligible_interval',now,1000);
    }
    if(sec%60===0) rows.push({
      ...at(sec/60,{...base,ctIntervals:meter.snapshot(now)}),
      definitionsMatch:true,checkpointFailures:0,counters:[imp/1000,exp/1000,0,0,0,0,0,0],
    });
  }
  assert.deepEqual([imp,exp],[86392,86279]);
  const accounting=points=>coverageReport(start,points).intervals.accounting;
  const a=accounting(rows);
  assert.equal(a.compared,2880);
  assert.equal(a.unverified,0);
  assert.equal(a.pendingOnly,1);
  assert.equal(a.socketChanges,1);
  assert.equal(a.deliveryGaps,1);
  assert.equal(a.spanMs,172800000);
  assert.equal(a.coveredMs,172671000);
  assert.equal(a.uncoveredMs,129000);
  assert.equal(a.tailMs,0);
  const missing=accounting(rows.filter((_,i)=>i!==2001));
  assert.ok(missing.unverified>0 && missing.spanMs<a.spanMs);
  rows[100].coverage.ctIntervals.series=rows[100].coverage.ctIntervals.series===1?2:1;
  const split=accounting(rows);
  assert.equal(split.seriesChanges,2);
  assert.equal(split.unverified,2);
  assert.ok(split.spanMs<a.spanMs);
});
