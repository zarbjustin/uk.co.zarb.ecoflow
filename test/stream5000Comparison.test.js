'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DaylightComparison, compareReadings, selectedSolar } = require('../.homeybuild/lib/stream5000Comparison');
const { Stream5000Monitoring, cloudFields } = require('../.homeybuild/lib/stream5000Monitoring');
const main = 'ES21SYNTHMAIN';
const member = 'ES22SYNTHMEMBER';
const other = 'ES21SYNTHOTHER';
const quota = {
  'sysEnergyStreamReport-bpSoc': 0, 'sysEnergyStreamReport-pvPwr': 1200,
  'sysEnergyStreamReport-bpPwr': -200, 'sysEnergyStreamReport-gridPwr': 500,
  'sysEnergyStreamReport-loadPwr': 1700, 'sysEnergyStreamReport-onGridPwr': 3000, private: 'never exported',
};
const start = 100000;
const period = 1800000;
const local = {
  receivedAt: start, systemPvW: 1200, systemGridW: -500, systemBatteryW: -150, systemSoc: 0,
  totalReceivedAt: start, solarKwh: 12.25,
};
const scope = {};
const tile = { main, scope, tileKwh: 0.25, wh: 250, receivedAt: start, samples: 1, coveredMs: 0, watts: 1200 };
const endLocal = { ...local, receivedAt: start + period, totalReceivedAt: start + period, solarKwh: 12.85 };
const endTile = { ...tile, receivedAt: start + period, samples: 31, coveredMs: period, tileKwh: 0.85, wh: 850 };
const tick = () => new Promise(resolve => setImmediate(resolve));
function pending() {
  const requests = [], routes = [];
  const client = {
    getMainSn: async (sn, options) => {
      assert.equal(options.fresh, true);
      routes.push(sn);
      return sn === other ? other : main;
    },
    getQuotaAll: (sn, options) => new Promise((resolve, reject) => {
      assert.equal(options.fresh, true);
      requests.push({ sn, ...options, resolve, reject });
    }),
  };
  const monitor = new Stream5000Monitoring();
  const read = (address, account = 'A', abort = new AbortController()) =>
    monitor.read(client, account, address, abort.signal, () => true);
  return { monitor, requests, routes, read, client };
}

test('overlapping monitoring reads share only the same verified account and main, never final checks or control reads', async () => {
  const h = pending();
  const all = Promise.all([h.read(main), h.read(member), h.read(main, 'B'), h.read(other)]);
  await tick();
  assert.deepEqual(h.requests.map(x => x.sn), [main, main, other]);
  const independent = h.client.getQuotaAll(main, { fresh: true });
  assert.equal(h.requests.length, 4);
  h.requests.forEach(x => x.resolve(quota));
  assert.deepEqual((await all).map(x => x.percent), [0, 0, 0, 0]);
  assert.equal(await independent, quota);
  assert.equal(h.routes.length, 8);
  const sample = h.monitor.latest('A', member);
  assert.equal(sample.main, main);
  assert.equal(sample.fields.systemBatteryW.value, -200);
  assert.equal(h.monitor.latest('B', member), undefined);
  const again = h.read(main);
  await tick();
  assert.equal(h.requests.length, 5, 'completed result is never reused');
  h.requests[4].resolve(quota);
  await again;
});

test('aborting a subscriber does not cancel its peer, and rotation discards old account results', async () => {
  const h = pending();
  const first = new AbortController();
  const a = h.read(main, 'A', first);
  const b = h.read(member);
  await tick(); first.abort();
  assert.equal(h.requests[0].signal.aborted, false);
  h.requests[0].resolve(quota);
  assert.equal(await a, null); assert.equal((await b).percent, 0);
  const retired = h.read(main);
  await tick();
  h.monitor.clear();
  assert.equal(h.requests[1].signal.aborted, true);
  h.requests[1].resolve(quota);
  assert.equal(await retired, null);
  assert.equal(h.monitor.latest('A', member), undefined);
  assert.equal(h.monitor.latest('A', main), undefined);
});

test('failed lookups, cancelled last reader and a changed main never cache a comparison', async () => {
  const h = pending();
  const retired = h.read(main);
  await tick(); h.client.getMainSn = async () => other;
  h.requests[0].resolve(quota);
  assert.equal(await retired, null);
  assert.equal(h.monitor.latest('A', main), undefined);
  const last = new AbortController();
  const stopped = h.read(other, 'A', last);
  await tick(); last.abort();
  assert.equal(h.requests[1].signal.aborted, true);
  h.requests[1].resolve(quota);
  assert.equal(await stopped, null);
  const rejected = h.read(other);
  await tick(); h.requests[2].reject(Error('offline'));
  await assert.rejects(rejected, /offline/);
  const retry = h.read(other);
  await tick(); h.requests[3].resolve(quota);
  assert.equal((await retry).percent, 0);
});

test('paired receipt comparison shows signed deltas, independently fresh zero and no private fields', () => {
  const fields = cloudFields(quota, start - 2000);
  const r = compareReadings(local, member, { systemSoc: { receivedAt: start, value: 0 } }, { main, fields }, tile, start);
  assert.equal(r.app.systemSoc.value, 0);
  assert.equal(r.cloud.systemSoc.delta, 0);
  assert.equal(r.cloud.systemBatteryW.delta, -50);
  assert.equal(r.cloud.systemGridW.oppositeSign, true);
  assert.equal(r.cloud.systemGridW.ageSec, 2);
  assert.equal(r.cloud.systemLoadW.delta, null);
  assert.equal(r.solar.systemPvW.delta, 0);
  assert.equal(r.cloud.systemPvW.delta, 0);
  assert.doesNotMatch(JSON.stringify(r), /SYNTH|private|never exported/);
  const mismatch = compareReadings(local, member, {}, { main: other, fields }, tile, start);
  assert.deepEqual(mismatch.cloud, {});
  assert.deepEqual(compareReadings(local, member, {}, { main, fields }, null, start).cloud, {});
});

test('stale, missing, out-of-order, unsupported and impossible values never become agreement', () => {
  const fields = cloudFields({ 'sysEnergyStreamReport-gridPwr': 167000000, 'sysEnergyStreamReport-pvPwr': -1,
    'sysEnergyStreamReport-bpSoc': false, 'sysEnergyStreamReport-bpPwr': '0', powGetPvSum: 400, units: [{ watts: 123 }] }, start);
  assert.deepEqual(fields, {});
  const app = {
    systemGridW: { value: -500, receivedAt: start - 30001 },
    systemSoc: { value: 0, receivedAt: start + 2 },
    systemBatteryW: { value: 167000000, receivedAt: start },
  };
  const r = compareReadings(local, main, app, undefined, null, start);
  assert.equal(r.app.systemGridW.value, null);
  assert.equal(r.app.systemGridW.delta, null);
  assert.equal(r.app.systemSoc, undefined);
  assert.equal(r.app.systemBatteryW.value, null);
  assert.deepEqual(r.solar, {});
});

test('mixed generation or member-only panels use one verified system, never a sum or another installation', () => {
  const converted = { getSolarComparison: sn => sn === member ? { ...tile, main: 'BK61SYNTHETIC' } : null };
  const native = { getSolarComparison: sn => sn === member ? tile : null };
  const inventory = { stream_solar: [converted], stream_5000_solar: [] };
  const homey = { drivers: { getDriver: id => ({ getDevices: () => inventory[id] }) } };
  assert.equal(selectedSolar(homey, member, start).watts, 1200);
  assert.equal(selectedSolar(homey, other, start), null);
  inventory.stream_5000_solar.push(native);
  assert.equal(selectedSolar(homey, member, start), null);
  inventory.stream_solar.length = 0;
  assert.equal(selectedSolar(homey, member, start), tile);
  inventory.stream_solar = null;
  assert.equal(selectedSolar(homey, member, start), null);
});

function begin() {
  const session = new DaylightComparison();
  assert.deepEqual(session.snapshot(local, tile, true), { status: 'started', dueAt: start + period });
  return session;
}
test('two manual endpoints report matched generation, resolution and interval coverage, with no reusable baseline', () => {
  const session = begin();
  assert.equal(session.snapshot(local, tile, false).status, 'early');
  const result = session.snapshot(endLocal, endTile, false);
  assert.equal(result.status, 'measured');
  assert.ok(Math.abs(result.localWh - 600) < 1e-6);
  assert.equal(result.homeyWh, 600);
  assert.equal(result.precisionWh, 1000 * (2 ** -20));
  assert.equal(result.coverage, 1);
  assert.equal(result.samples, 30);
  assert.equal(result.elapsedSec, 1800);
  assert.equal(session.snapshot(endLocal, endTile, false).status, 'unknown');
  assert.doesNotMatch(JSON.stringify(result), /SYNTH|scope|serial/);
});

test('daylight comparison withholds invalid intervals and separates flat totals from gaps and rollback', () => {
  const finish = (delta = {}, tileDelta = {}) => begin().snapshot({ ...endLocal, ...delta }, { ...endTile, ...tileDelta }, false).status;
  assert.equal(finish({ solarKwh: null }), 'unknown');
  assert.equal(finish({ solarKwh: 12 }), 'rollback');
  assert.equal(finish({}, { tileKwh: 0.15 }), 'rollback');
  assert.equal(finish({}, { main: other }), 'unknown');
  assert.equal(finish({}, { scope: {} }), 'unknown');
  assert.equal(finish({}, { receivedAt: start }), 'unknown');
  assert.equal(finish({}, { coveredMs: 1080000 }), 'partial');
  assert.equal(finish({ solarKwh: 12.25 }), 'unchanged');
  assert.equal(finish({ solarKwh: 12.25 }, { tileKwh: 0.25, wh: 250 }), 'no_change');
  assert.equal(finish({ solarKwh: 3000 }), 'unknown');
  const late = endLocal.receivedAt + 61000;
  assert.equal(finish({ receivedAt: late, totalReceivedAt: late }, { receivedAt: late }), 'expired');
});

test('a late main confirmation cannot replace a newer report for the same paired address', async () => {
  const h = pending();
  let finish;
  let checks = 0;
  h.client.getMainSn = async () => ++checks === 2 ? new Promise(resolve => { finish = resolve; }) : main;
  const earlier = h.read(main);
  await tick();
  h.requests[0].resolve(quota);
  await tick();
  const later = h.read(main);
  await tick();
  h.requests[1].resolve({ ...quota, 'sysEnergyStreamReport-pvPwr': 456 });
  await later;
  finish(main);
  await earlier;
  assert.equal(h.monitor.latest('A', main).fields.systemPvW.value, 456);
});

test('read once exports only numeric instant fields and cannot match an old local receipt', () => {
  const fields = cloudFields(quota, start);
  const r = compareReadings({ ...local, private: member, systemSoc: 800, systemBatteryW: 167000000 },
    main, fields, { main, fields }, tile, start);
  assert.equal(r.systemSoc, null);
  assert.equal(r.app.systemSoc.delta, null);
  assert.equal(r.systemBatteryW, null);
  assert.equal(r.cloud.systemBatteryW.delta, null);
  assert.doesNotMatch(JSON.stringify(r), /private|SYNTH|solarKwh|totalReceivedAt/);
  const stale = compareReadings(local, main, fields, { main, fields }, tile, start + 30001);
  assert.equal(stale.systemPvW, null);
  assert.deepEqual([stale.solar, stale.cloud, stale.app], [{}, {}, {}]);
  assert.equal(begin().snapshot(endLocal, { ...endTile, tileKwh: 0.25, wh: 250 }, false).status, 'unchanged');
  assert.equal(begin().snapshot({ ...endLocal, systemPvW: NaN }, endTile, false).status, 'unknown');
  assert.equal(begin().snapshot(endLocal, { ...endTile, samples: NaN }, false).status, 'unknown');
});

test('30 minutes of linked generation integrate once alongside an ignored relay, without changing the meter during comparison', () => {
  const { SolarGeneration } = require('../.homeybuild/lib/stream5000Solar');
  const { systemSolarWatts } = require('../.homeybuild/lib/stream5000SolarSystems');
  const generation = new SolarGeneration(250);
  const session = new DaylightComparison();
  const total = systemSolarWatts(main, { ...quota, powGetPvSum: 1200 });
  for (let minute = 0; minute <= 30; minute++) {
    const now = start + minute * 60000;
    const receipt = { connectionEpoch: 1, receivedAt: now, receivedMonoMs: now, isCurrent: () => true };
    assert.equal(generation.observe(main, total, receipt, now), true);
    assert.equal(generation.observe(member, 1200, { ...receipt, receivedMonoMs: now + 10 }, now + 10), false);
    if (minute === 0 || minute === 30) {
      const before = generation.wh;
      const result = session.snapshot({
        ...local, receivedAt: now, totalReceivedAt: now, solarKwh: Math.fround(12.25 + minute * 0.02),
      }, { ...generation.comparison(main, now), main, scope, tileKwh: before / 1000 }, minute === 0);
      assert.equal(generation.wh, before);
      if (minute === 0) assert.equal(result.status, 'started');
      else {
        assert.equal(result.status, 'measured');
        assert.ok(Math.abs(result.localWh - result.homeyWh) <= result.precisionWh);
        assert.equal(result.homeyWh, 600);
        assert.equal(result.coverage, 1);
        assert.equal(result.samples, 30);
      }
    }
  }
  assert.equal(generation.wh, 850);
});

test('signed comparison accepts nested system watts only alongside verified SOC and rejects mixed-shape conflicts',async()=>{
  const h=pending();
  const a=h.read(member);
  await tick();
  h.requests[0].resolve({
    'sysEnergyStreamReport-bpSoc':0, 'sysEnergyStreamReport-gridPwr':-900,
    'sysEnergyStreamReport-bpPwr':100, 'sysEnergyStreamReport-loadPwr':false,
    sysEnergyStreamReport:{bpSoc:0,gridPwr:-900,bpPwr:-100,pvPwr:0,loadPwr:0},
    unitEnergyStreamReport:{bpPwr:9900}, watts:1234,
  });
  assert.equal((await a).percent,0);
  const {fields}=h.monitor.latest('A',member);
  assert.deepEqual(Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.value])),{
    systemSoc:0,systemPvW:0,systemGridW:-900,
  });
  for (const raw of [{sysEnergyStreamReport:{bpSoc:90,bpPwr:10}},
    {'sysEnergyStreamReport-bpSoc':0,sysEnergyStreamReport:{bpSoc:99}},
    {data:{batterySoc:0,batteryPower:10,online:1}}]) {
    const b=h.read(member);
    await tick(); h.requests.at(-1).resolve(raw);
    assert.equal(await b,null);
    assert.equal(h.monitor.latest('A',member),undefined);
  }
  assert.deepEqual(cloudFields({sysEnergyStreamReport:{gridPwr:'0',bpPwr:null,pvPwr:-1,loadPwr:Infinity}},start),{});
});

test('linked comparison aligns each receipt independently and requires strictly less than five seconds for a delta', () => {
  const { linkedComparison } = require('../.homeybuild/lib/stream5000Comparison');
  const last = start + 4500;
  const sample = {
    at: start, last, loadStatus: 'unverified',
    values: { battery: -900, soc: 0, grid: -22, pv: 0, load: 800, reserve: 100, floor: 0, ceiling: 100,
      chargeLimit: 0, dischargeLimit: 0, portInput: 0, portOutput: 0, inverterInput: 0, inverterOutput: 0,
      meterInput: 0, meterOutput: 0 },
  };
  sample.receipts = Object.fromEntries(Object.keys(sample.values).map(key => [key, start + 4000]));
  sample.receipts.soc = start + 1000;
  const input = {
    systemBatteryW: { value: 920, receivedAt: start - 999 }, systemSoc: { value: 0, receivedAt: start - 999 },
    systemLoadW: { value: 850, receivedAt: start }, systemGridW: { value: 9, receivedAt: start - 1000 },
  };
  const check = (now = last, tile = null) => linkedComparison(sample, main, input, undefined, tile, now);
  const r = check();
  assert.equal(r.app.systemBatteryW.skewMs, 4999);
  assert.equal(r.app.systemBatteryW.delta, 1820);
  assert.equal(r.app.systemBatteryW.oppositeSign, true);
  assert.equal(r.app.systemSoc.skewMs, 1999);
  assert.equal(r.app.systemSoc.delta, 0);
  assert.equal(r.app.systemGridW.skewMs, 5000);
  assert.equal(r.app.systemGridW.delta, null);
  assert.equal(r.app.systemGridW.oppositeSign, false);
  assert.equal(r.app.systemLoadW.delta, null);
  assert.equal(r.systemLoadW, undefined);
  assert.equal(r.diagnostic.allLimitsZero, true);
  assert.equal(r.diagnostic.floor, 0);
  assert.equal(r.diagnostic.reserve, 100);
  assert.throws(() => check(last - 1), /unavailable/);
  assert.throws(() => check(start + 8000), /unavailable/);
  assert.throws(() => check(last, { main: other }), /unavailable/);
  sample.values.floor = 90;
  sample.values.ceiling = 70;
  assert.equal(check().diagnostic.floor, null);
  sample.values.floor = 0;
  Object.assign(sample.receipts, { soc: null, grid: last + 1, battery: start - 1, reserve: null, ceiling: null, portInput: last + 1 });
  const malformed = check();
  assert.equal(malformed.systemBatteryW, null);
  assert.equal(malformed.systemSoc, null);
  assert.equal(malformed.systemGridW, null);
  assert.equal(malformed.app.systemBatteryW.delta, null);
  assert.deepEqual(malformed.diagnostic, {
    loadStatus: 'unverified', loadReason: undefined, allLimitsZero: false, reserve: null, floor: null,
    validLimits: 7, zeroLimits: 7, availableCharge: null, availableDischarge: null, chargeLimit: 0, dischargeLimit: 0,
  });
});

test('a raw 100 percent backup ratio or zero bounds never become authority to request power', () => {
  const { powerPlan } = require('../.homeybuild/lib/stream5000PowerPlan');
  const snapshot = { model: 'ES21', version: 'demo', at: start, last: start,
    values: { connection: 'onGrid', faults: 0, point: 0, pointAfter: 0, soc: 65, reserve: 100, floor: 0, ceiling: 100,
      availableCharge: 1500, availableDischarge: 1500, chargeLimit: 0, dischargeLimit: 500, portInput: 0, portOutput: 500,
      inverterInput: 0, inverterOutput: 500, meterInput: 0, meterOutput: 500 } };
  const plan = (mode, stopAt) => powerPlan({ mode, stopAt, watts: 100, minutes: 5 }, snapshot, start);
  assert.throws(() => plan('discharge', 60), /level/);
  assert.throws(() => plan('charge', 80), /limits/);
  assert.throws(() => plan('solar', 80), /limits/);
});

test('a one-shot comparison separates changed power, repeated cache receipts and genuinely renewed samples', () => {
  const { linkedComparison } = require('../.homeybuild/lib/stream5000Comparison');
  const stamp = start + 2000;
  const sample = { at: start, last: stamp, values: { battery: 400, grid: 0, soc: 72 },
    receipts: { battery: stamp, grid: stamp, soc: stamp }, loadStatus: 'unavailable' };
  const fields = (value, receivedAt) => ({
    systemBatteryW: { value, receivedAt }, systemGridW: { value: 0, receivedAt }, systemSoc: { value: 72, receivedAt },
  });
  const before = { app: fields(350, start), cloud: { main, fields: fields(350, start) }, at: start };
  const compare = (w, ts, pre = before) => linkedComparison(sample, main, fields(w, ts),
    { main, fields: fields(w, ts) }, null, stamp + 3000, pre);
  for (const source of ['app', 'cloud']) {
    for (const ts of [start, stamp - 1, stamp + 1]) {
      const row = compare(-410, ts)[source].systemBatteryW;
      assert.equal(row.value, -410);
      assert.equal(row.timing, 'changed');
      assert.equal(row.delta, null);
      assert.equal(row.oppositeSign, false);
      assert.equal(row.order, ts < stamp ? 'earlier' : 'later');
    }
    const renewed = compare(350, stamp)[source].systemBatteryW;
    assert.equal(renewed.delta,-50);
    assert.equal(renewed.timing,undefined);
    assert.equal(renewed.skewMs,0);
    const repeated = compare(350,start)[source].systemBatteryW;
    assert.equal(repeated.timing,'reused');
    assert.equal(repeated.skewMs,2000);
    assert.equal(repeated.ageSec,5);
    assert.equal(repeated.delta,-50); // Repair shows context. Reuse cannot establish a second observation.
    const first = compare(410, stamp, { app:{}, at:start })[source].systemBatteryW;
    assert.equal(first.delta,10);
    assert.equal(first.skewMs,0);
    const regressed = compare(350,start-1)[source].systemBatteryW;
    assert.equal(regressed.delta,null);
    assert.equal(regressed.timing,'regressed');
    const tooFar = compare(350,stamp-5000)[source].systemBatteryW;
    assert.equal(tooFar.delta,null);
    assert.equal(tooFar.timing,'outsideWindow');
    assert.equal(compare(410,stamp)[source].systemGridW.delta,0);
    assert.equal(compare(410,stamp)[source].systemSoc.delta,0);
    assert.equal(compare(410,stamp+3001)[source].systemBatteryW,undefined);
  }
  const mismatch = { ...before, cloud: { main: other, fields: before.cloud.fields } };
  assert.equal(compare(410,stamp,mismatch).cloud.systemBatteryW.delta,10);
  const noCurrent = linkedComparison(sample,main,{},undefined,null,stamp,before);
  assert.deepEqual(noCurrent.app,{});
  assert.deepEqual(noCurrent.cloud,{});
});

test('eight complete limits are distinct from mixed, unavailable and invalid bounds even with positive capabilities', () => {
  const { linkedComparison } = require('../.homeybuild/lib/stream5000Comparison');
  const names = ['chargeLimit','dischargeLimit','portInput','portOutput','inverterInput','inverterOutput','meterInput','meterOutput'];
  const values = { availableCharge: 1200, availableDischarge: 900, ...Object.fromEntries(names.map(n=>[n,0])) };
  const receipts = Object.fromEntries(Object.keys(values).map(n=>[n,start]));
  const check = () => linkedComparison({ at:start,last:start,values,receipts,loadStatus:'unsupported' },
    main,{},undefined,null,start).diagnostic;
  assert.equal(check().allLimitsZero,true);
  assert.equal(check().availableCharge,1200);
  assert.equal(check().chargeLimit,0);
  for (const [i,name] of names.entries()) {
    values[name]=250;
    assert.equal(check().validLimits,8);
    assert.equal(check().zeroLimits,7-i);
    assert.equal(check().allLimitsZero,false);
  }
  for (const bad of [null, -1, 1.2, 100001, NaN, Infinity, '0']) {
    values.chargeLimit=bad;
    assert.equal(check().chargeLimit,null);
    assert.equal(check().validLimits,7);
  }
  values.availableDischarge=0xffff;
  receipts.availableCharge=start+1;
  assert.equal(check().availableDischarge,null);
  assert.equal(check().availableCharge,null);
  values.availableDischarge=800;
  for (const name of names) delete receipts[name];
  const missing=check();
  assert.equal(missing.allLimitsZero,false);
  assert.equal(missing.validLimits,0);
  assert.equal(missing.zeroLimits,0);
  assert.equal(missing.availableDischarge,800);
  assert.equal(missing.dischargeLimit,null);
});
