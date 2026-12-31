'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { RecoveryTiming, checkedTiming, recoverySummary } = require('../.homeybuild/lib/recoveryTiming');
const { LinkedPollTiming } = require('../.homeybuild/lib/linkedPollTiming');
const { LocalMonitor, localPin } = require('../.homeybuild/lib/stream5000LocalMonitor');
const { PollTimeout, BatteryHealth, PairStudy } = require('../.homeybuild/lib/streamReliability');
const { comparePower } = require('../.homeybuild/lib/stream5000PairDiagnostics');

test('duration bins include zero and exact bounds, ignore invalid values and never truncate overflow', () => {
  const t = new RecoveryTiming();
  for (const n of [-1, null, NaN, Infinity, '500', 1.2, 2 ** 53]) t.record(n);
  assert.equal(t.snapshot().total, 0);
  assert.equal(t.snapshot().p50, null);
  for (const n of [0, 250, 251, 500, 501, 1000, 2000, 3000, 5000, 8000, 10000, 20000, 30000, 60000, 60001]) t.record(n);
  const r = t.snapshot();
  assert.deepEqual(r.bins, [2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  assert.equal(r.maximum, 60001);
  assert.equal(r.p50, 3000);
  assert.equal(r.p95, null);
  assert.equal(checkedTiming({ ...r, maximum: 59999 }), undefined);
  r.bins[0] = 999;
  assert.equal(t.snapshot().total, 15);
  for (let i = 0; i < 5; i++) t.record(0);
  assert.equal(t.snapshot().p95, 60000);
});

test('recovery duration is field-specific, with no invented return after a clock discontinuity', () => {
  const h = new BatteryHealth();
  h.update(1, true, true);
  h.update(2000, false, false, 'timeout', 'main');
  h.update(3000, true, false);
  h.update(4500, true, true);
  h.update(5000, false, false);
  h.clockBreak();
  h.update(6000, true, true);
  assert.equal(h.recovery().soc.total, 1);
  assert.equal(h.recovery().soc.maximum, 2500);
  assert.equal(h.recovery().power.maximum, 1000);
  assert.equal(h.snapshot().powerLosses, 2);
  assert.equal(h.snapshot().powerReturns, 1);
});

function rig(steps) {
  const pin = group => localPin('unit', 'main', 'revision', group);
  let now = 100000, calls = 0, enabled = true;
  const monitor = new LocalMonitor(pin('group'), async () => {
    const step = steps[calls++];
    if (step instanceof Error) throw step;
    return { groupKey: 'group', fields: {
      systemBatteryW: { receivedAt: now, value: 0 },
      ...(step === 'both' ? { systemSoc: { receivedAt: now, value: 0 } } : {}),
    } };
  }, key => enabled ? pin(key) : null, () => now);
  return {
    monitor, revoke: () => { enabled = false; },
    async at(offset) { now = 100000 + offset; await monitor.tick(); return calls; },
  };
}
const main = new PollTimeout('main');

test('two main timeouts after fresh zero watts and zero SOC allow a bounded second retry, then back off', async () => {
  const r = rig(['both', main, main, main, 'both']);
  assert.equal(await r.at(0), 1);
  assert.equal(await r.at(10000), 2);
  assert.equal(await r.at(29999), 2);
  assert.equal(await r.at(30000), 3);
  assert.equal(await r.at(49999), 3);
  assert.equal(r.monitor.batteryPoint(), undefined);
  assert.equal(await r.at(50000), 4);
  assert.equal(await r.at(109999), 4);
  assert.equal(await r.at(110000), 5);
  assert.equal(r.monitor.batteryPoint().value, 0);
  assert.equal(r.monitor.healthSnapshot().timeoutMain, 3);
  assert.equal(r.monitor.healthSnapshot().powerReturns, 1);
});

test('partial or old success, mixed failures and initial timeouts retain normal backoff', async () => {
  for (const first of ['power', 'both']) {
    for (const error of [main, new PollTimeout('opening'), new PollTimeout('closing'), Error('busy'), Error('discovery'), Error('timeout')]) {
      const r = rig([first, error, main, 'both']);
      const firstFailure = first === 'both' && error === main ? 30000 : 10000;
      await r.at(0);
      await r.at(firstFailure);
      await r.at(firstFailure + 20000);
      assert.equal(await r.at(firstFailure + 59999), 3);
      assert.equal(await r.at(firstFailure + 60000), 4);
    }
  }
  const r = rig([main, main, 'both']);
  await r.at(0);
  await r.at(20000);
  assert.equal(await r.at(59999), 2);
  assert.equal(await r.at(60000), 3);
});

test('a retry after relinking cannot start a read or expose a previous session', async () => {
  const r = rig(['both', main, main]);
  for (const n of [0, 10000, 30000]) await r.at(n);
  r.revoke();
  assert.equal(await r.at(50000), 3);
  assert.equal(r.monitor.recoverySnapshot(), undefined);
});

test('field-level fallback rejects stale, future, pre-route or invalid SOC without losing a real zero', async () => {
  const r = rig([main]);
  await r.at(0);
  const point = (value, receivedAt = 100000) => ({ value, receivedAt });
  const app = { systemBatteryW: point(0), systemSoc: point(101) };
  const cloud = { systemBatteryW: point(100), systemSoc: point(0) };
  assert.deepEqual(r.monitor.fallbackSources(app, cloud, 0), { power: 'app', soc: 'cloud' });
  for (const t of [70000, 100001, NaN]) {
    assert.deepEqual(r.monitor.fallbackSources(app, { systemSoc: point(0, t) }, 0), { power: 'app', soc: 'none' });
  }
  assert.deepEqual(r.monitor.fallbackSources(app, cloud, 100000), { power: 'none', soc: 'none' });
  assert.equal(r.monitor.fallbackSources(app, cloud, NaN), undefined);
  assert.equal(r.monitor.current('systemSoc'), false);
  assert.equal(r.monitor.batteryPoint(), undefined);
});

test('timeout fallback remains unknown on a missed callback and never borrows the next success', () => {
  const t = new LinkedPollTiming();
  t.begin('main')(undefined, true);
  t.begin('main')();
  t.recordFallback(() => ({ power: 'app', soc: 'app' }));
  t.begin('closing')(undefined, true, true);
  t.recordFallback(() => ({ power: 'cloud', soc: 'none' }));
  t.recordFallback(() => ({ power: 'app', soc: 'app' }));
  const r = t.recovery();
  assert.deepEqual(r.socFallback, { app: 0, cloud: 0, none: 1, unknown: 1 });
  assert.deepEqual(r.powerFallback, { app: 0, cloud: 1, none: 0, unknown: 1 });
  assert.equal(r.timeouts.sharedDeadline, 1);
  const data = { ...r, ...new BatteryHealth().recovery(), serial: 'PRIVATE' };
  data.main.p50 = 'PRIVATE';
  data.powerFallback.extra = 'PRIVATE';
  const summary = () => recoverySummary({ getLocalRecovery: () => data });
  assert.ok(summary());
  assert.doesNotMatch(JSON.stringify(summary()), /PRIVATE/);
  data.powerFallback.none++;
  assert.equal(summary(), null);
  assert.equal(recoverySummary({ getLocalRecovery() { throw Error('PRIVATE'); } }), null);
});

test('large power steps are attributed once per independent pair, only across continuous observations', () => {
  const study = new PairStudy();
  let at = 1000;
  for (const [local, cloud] of [[5, 5], [505, 5], [505, 1005], [5, 505]]) {
    const pair = comparePower({ value: local, at }, { value: cloud, at }, at);
    study.awaiting(at);
    study.observe(pair);
    study.observe(pair);
    at += 9900;
  }
  const report = study.snapshot();
  assert.equal(report.stepLocalOnly, 1);
  assert.equal(report.stepCloudOnly, 1);
  assert.equal(report.stepBoth, 1);
  assert.equal(report.sustainedRuns, 1);
  assert.equal(report.difference500AfterStep, 3);
});

test('a late cloud report can finish the same poll, and lower clock readings retire the retry shortcut', async () => {
  const study = new PairStudy();
  const vote = (at, local) => study.observe(comparePower({ at, value: local }, { at: at + 4999, value: 0 }, at + 4999));
  vote(1000, 800);
  study.awaiting(10900);
  study.awaiting(10900);
  vote(10900, 0);
  assert.equal(study.snapshot().difference500NextUnder100, 1);
  assert.equal(study.snapshot().difference500Interrupted, 0);
  const r = rig(['both', main, main, main, 'both']);
  await r.at(0);
  await r.at(10000);
  assert.equal(await r.at(9999), 2);
  assert.equal(await r.at(10001), 3);
  assert.equal(await r.at(30001), 4);
  assert.equal(await r.at(50001), 4);
  assert.equal(await r.at(70001), 5);
});
