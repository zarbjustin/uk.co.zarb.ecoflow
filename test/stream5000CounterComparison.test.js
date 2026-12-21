'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CounterComparison } = require('../.homeybuild/lib/stream5000CounterComparison');
const start = 5_000_000, period = 1800000;
const point = (kWh, at) => ({kWh, at});
function endpoint(ms, override = {}) {
  const at = start + ms;
  const counters = {
    charged: point(ms ? 100.25 : 100, at),
    discharged: point(ms ? 20.125 : 20, at),
    generated: point(23, at), imported: point(ms ? 30.5 : 30, at),
    exported: point(0, at), consumed: point(ms ? 40.5 : 40, at),
  };
  return {
    scope:'PRIVATE_BINDING', firmware:'1.2.3.4', generation:5, samples:ms ? 121 : 1, skipped:1, projectionFailures:0, gaps:1, coveredMs:ms,
    at, counters, chargedWh: ms ? 300240 : 300000, dischargedWh: ms ? 50125 : 50000,
    chargedTile: ms ? 300.24 : 300, dischargedTile: ms ? 50.125 : 50, ...override,
  };
}
const run = (session, phase, sample, current = sample.at) => session.run(phase, async () => sample, () => current);
async function begin() {
  const session = new CounterComparison();
  const result = await run(session, 'start', endpoint(0));
  assert.deepEqual(result,{status:'started', earliest:start+60000, latest:start+1860000});
  return session;
}
const compare = async (changes={}, ms=period) => run(await begin(), 'finish', endpoint(ms,changes), start+ms);
const row = (r,key) => r.rows.find(x=>x.name===key);

test('compares changes despite unrelated origins without leaking serials, lifetime totals or group', async () => {
  const result = await compare();
  assert.equal(result.status,'compared');
  assert.equal(result.homeySec,1800);
  assert.equal(result.samples,120);
  const charged = row(result,'charged'), discharged = row(result,'discharged');
  assert.equal(charged.status,'measured');
  assert.equal(charged.nativeWh,250);
  assert.equal(charged.integratedWh,240);
  assert.ok(Math.abs(charged.homeyWh-240)<1e-8);
  assert.ok(Math.abs(charged.differenceWh-10)<1e-8);
  assert.equal(discharged.differenceWh,0);
  for (const key of ['generated','imported','exported','consumed']) {
    assert.equal(row(result,key).status,'native');
    assert.equal(row(result,key).homeyWh,undefined);
  }
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BINDING|1\.2\.3\.4|300240|chargedTile/);
});

test('a quiet native counter and rounded Homey projection cannot imply charging or calibration', async () => {
  const sample = endpoint(period);
  sample.counters.charged.kWh = 100;
  const result = await compare({...sample, chargedWh:300000.38,chargedTile:300});
  const charged = row(result,'charged');
  assert.equal(charged.status,'stationary');
  assert.equal(charged.homeyWh,0);
  assert.equal(charged.nativeWh,0);
  assert.ok(Math.abs(charged.integratedWh-0.38)<1e-8);
  assert.equal(charged.resolutionWh,1000*2**-17);
});

test('observed decreases, unsupported fields, excessive jumps and malformed totals cannot fill gaps', async () => {
  const {counters} = endpoint(period);
  counters.charged.kWh=0;
  delete counters.imported;
  counters.generated.kWh=110;
  const result=await compare({counters});
  for (const [key,status] of [['charged','decreased'],['imported','missing'],['generated','jump']]) {
    assert.deepEqual(row(result,key),{name:key,status});
  }
  assert.equal(row(result,'discharged').status,'measured');
  for (const invalid of [-1,NaN,Infinity,null,'100',100000000]) {
    counters.charged.kWh=invalid;
    assert.equal((await compare({counters})).status,'unavailable');
  }
  assert.equal(row(await compare({chargedWh:1,chargedTile:0.001}),'charged').status,'decreased');
  assert.equal(row(await compare({chargedWh:999000,chargedTile:999}),'charged').status,'jump');
});

test('missing, reversed, stale or mismatched timing and failed tile writes invalidate the comparison', async () => {
  for (const changes of [{at:start+period-10001},{at:start+period+1},{chargedTile:300},{dischargedTile:null},
    {chargedWh:NaN},{at:NaN},{samples:NaN},{projectionFailures:NaN},{counters:{}},{coveredMs:-1}]) {
    assert.equal((await compare(changes)).status,'unavailable');
  }
  for(const at of [start+period-10001,start+period+1,Infinity]) {
    const {counters}=endpoint(period);
    counters.charged.at=at;
    assert.equal((await compare({counters})).status,'unavailable');
  }
  const result = await compare({at:start+period-3000,coveredMs:period-3000});
  assert.equal(row(result,'charged').skewSec,3);
  assert.equal(result.homeySec,1797);
});

test('reconnects, ignored gaps, skipped SDK writes, lost coverage or a changed binding never span intervals',async()=>{
  for(const changes of [{generation:6},{skipped:2},{projectionFailures:1},{gaps:2},{samples:1},{coveredMs:period-1},{coveredMs:period+1}]) {
    assert.equal((await compare(changes)).status,'gap');
  }
  for(const changes of [{scope:'OTHER'},{firmware:'2.0.0.1'}]) assert.equal((await compare(changes)).status,'scope');
});

test('window and phase guards reject repeat or arbitrary actions before any network access', async () => {
  const s=await begin();
  const never=()=>assert.fail('unexpected read');
  let reads=0;
  const read=()=>{reads++;return never();};
  for(const invalid of ['start','x', {}, null]) assert.equal((await s.run(invalid,read,()=>start)).status,'invalid');
  assert.equal((await s.run('finish',read,()=>start+59999)).status,'early');
  assert.equal((await s.run('finish',read,()=>start+1860001)).status,'expired');
  assert.equal((await s.run('finish',read,()=>start+period)).status,'invalid');
  assert.equal((await (await begin()).run('finish',read,()=>start-1)).status,'expired');
  assert.equal(reads,0);
  assert.equal((await compare({},60000)).status,'compared');
  assert.equal((await compare({},1860000)).status,'compared');
});

test('a busy check can retry in the same window, a failed or completed pair cannot be replayed', async () => {
  const s=await begin();
  const time=()=>start+period;
  assert.equal((await s.run('finish',async()=>{throw Error('busy');},time)).status,'busy');
  assert.equal((await run(s,'finish',endpoint(period))).status,'compared');
  assert.equal((await run(s,'finish',endpoint(period))).status,'invalid');
  const other=await begin();
  assert.deepEqual(await other.run('finish',async()=>{throw Error('private detail');},time),{status:'unavailable'});
  assert.equal((await run(other,'finish',endpoint(period))).status,'invalid');
});

test('concurrent requests are excluded and disconnect erases evidence even if a late read resolves', async () => {
  const s=await begin();
  let active,release;
  const pending=s.run('finish',signal=>new Promise(resolve=>{active=signal;release=resolve;}),()=>start+period);
  assert.equal((await run(s,'finish',endpoint(period))).status,'busy');
  s.cancel();
  assert.ok(active.aborted);
  release(endpoint(period));
  assert.deepEqual(await pending,{status:'cancelled'});
  assert.equal((await run(s,'finish',endpoint(period))).status,'invalid');
});

test('a register received just before the one-minute mark retains its actual receipt duration', async () => {
  const {counters} = endpoint(60000);
  counters.charged.at -= 120;
  const result = await compare({counters},60000);
  assert.equal(row(result,'charged').elapsedSec,59.88);
  assert.equal(row(result,'charged').skewSec,0.12);
});
