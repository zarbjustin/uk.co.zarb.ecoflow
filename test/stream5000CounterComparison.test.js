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

const { DailyEnergyReport, GridCoverage, localDay } = require('../.homeybuild/lib/streamDailyEnergy');

test('London midnight includes both DST transitions and does not borrow the preceding day',()=>{
  for(const [date,hours] of [['2026-03-29',23],['2026-10-25',25],['2026-12-25',24]]){
    const day=localDay(Date.parse(date+'T12:00:00Z'),'Europe/London');
    assert.equal(day.day,date);
    assert.equal(day.end-day.start,hours*3600000);
    assert.equal(localDay(day.end-1,'Europe/London').day,date);
    assert.notEqual(localDay(day.start-1,'Europe/London').day,date);
    assert.notEqual(localDay(day.end,'Europe/London').day,date);
  }
  assert.throws(()=>localDay(0,'Europe/London'));
  assert.throws(()=>localDay(start,'INVALID_ZONE'));
});

test('direct CT1, relay and unknown use exclusive intervals, never interpolate gaps, repeats or a changed host',()=>{
  const scope={},g=new GridCoverage();
  const step=(ms,source,host='A')=>g.observe(host,scope,source,start+ms);
  step(0,'direct');step(1000,'direct');step(1000,'direct');step(2000,'relay');
  step(3000,'relay');step(4000,undefined);step(5000,'direct');step(8000,'direct');
  const a=g.read('A',start+8000);
  assert.equal(a.direct,1000);assert.equal(a.relay,1000);
  assert.equal(g.read('B',start+8000),undefined);
  assert.equal(g.read('A',start+10001),undefined);
  step(9000,'direct','B');
  assert.notEqual(g.read('B',start+9000).epoch,a.epoch);
  assert.equal(g.read('B',start+9000).direct,0);
  step(1000,'direct','B');
  assert.equal(g.read('B',start+1000).direct,0);
});

async function dailyCheck(daily=new DailyEnergyReport(),modify=()=>{}) {
  const session=new CounterComparison(daily,()=> 'UTC');
  const a=endpoint(0), b=endpoint(period);
  const epoch={},scope={};
  for(const s of [a,b]){
    const ms=s.at-start;
    s.grid={at:s.at,epoch,direct:ms,relay:0,meter:{scope,at:s.at,imported:ms?500:10,exported:0}};
    s.solar={epoch,scope,at:s.at,wh:ms?99:0,coveredMs:ms};
  }
  b.counters.generated.kWh+=0.1;
  modify(a,b);
  assert.equal((await run(session,'start',a)).status,'started');
  return run(session,'finish',b);
}

test('daily summary compares only matching scopes and reveals unobserved time without IDs or raw totals',async()=>{
  const daily=new DailyEnergyReport();
  const r=await dailyCheck(daily);
  assert.equal(r.daily.rows.length,6);
  assert.equal(r.daily.directMs,period);
  assert.equal(r.daily.unknownMs,start);
  assert.equal(row(r.daily,'charged').missingMs,start);
  assert.equal(row(r.daily,'consumed').homeyWh,null);
  assert.equal(row(r.daily,'imported').differenceWh,10);
  assert.equal(row(r.daily,'exported').differenceWh,0);
  assert.ok(Math.abs(row(r.daily,'generated').differenceWh-1)<1e-6);
  assert.doesNotMatch(JSON.stringify(r.daily),/scope|epoch|PRIVATE|1\.2\.3\.4|300240/);
  assert.equal((await dailyCheck(daily)).daily,null);
  const reboot=await dailyCheck();
  assert.equal(row(reboot.daily,'charged').observedMs,period);
});

test('daily summary refuses grid deltas on relay, sampling gaps, reset or changed source and skips crossed Solar epochs',async()=>{
  for(const change of [s=>{s.grid.relay=10000;s.grid.direct-=10000;},s=>{s.grid.direct-=1000;},
    s=>{s.grid.meter.scope={};},s=>{s.grid.meter.imported=0;},s=>{s.grid.epoch={};}]){
    const r=await dailyCheck(undefined,(a,b)=>{change(b);b.solar.epoch={};});
    assert.equal(row(r.daily,'imported').homeyWh,null);
    assert.equal(row(r.daily,'generated').homeyWh,null);
    assert.equal(r.daily.directMs+r.daily.relayMs+r.daily.unknownMs,start+period);
  }
  const reset=await dailyCheck(undefined,(a,b)=>{b.counters.imported.kWh=1;delete b.counters.consumed;});
  for(const key of ['imported','consumed']){
    assert.equal(row(reset.daily,key).nativeWh,null);
    assert.equal(row(reset.daily,key).missingMs,start+period);
  }
});

test('midnight overlap, lost battery coverage and changed firmware never qualify a day',async()=>{
  const session=new CounterComparison(new DailyEnergyReport(),()=> 'UTC');
  const shift=day=>{const d=endpoint(day);d.at+=86400000-start-10000;
    for(const v of Object.values(d.counters))v.at=d.at;return d;};
  assert.equal((await run(session,'start',shift(0))).status,'started');
  assert.equal((await run(session,'finish',shift(period))).daily,null);
  for(const key of ['firmware','scope','gaps','generation','projectionFailures']){
    const r=await dailyCheck(undefined,(a,b)=>{b[key]+=1;});
    assert.equal(r.daily,undefined);
    assert.match(r.status,/scope|gap/);
  }
});

test('two disjoint checks add exactly once and timezone changes and a restart start empty',async()=>{
  const daily=new DailyEnergyReport();
  const window=(base,zone,acc=daily)=>{
    const a=endpoint(0),b=endpoint(period);
    for(const s of [a,b]){
      s.checkedAt=s.at+=base;
      for(const item of Object.values(s.counters))item.at=s.at;
    }
    return acc.record(a,b,[{name:'charged',nativeWh:10,homeyWh:8,differenceWh:2}],zone);
  };
  window(0,'UTC');
  const b=window(period+1000,'UTC');
  assert.equal(row(b,'charged').nativeWh,20);
  assert.equal(row(b,'charged').differenceWh,4);
  assert.equal(row(b,'charged').observedMs,2*period);
  assert.equal(row(window(period*3,'UTC',new DailyEnergyReport()),'charged').nativeWh,10);
  assert.equal(row(window(period*3,'Europe/London'),'charged').nativeWh,10);
});

test('daily coverage keeps native-only windows out of the matched difference and refuses missing PV coverage',async()=>{
  const daily=new DailyEnergyReport();
  const r=await dailyCheck(daily,(a,b)=>{b.solar.coveredMs=NaN;});
  const original=row(r.daily,'generated');
  assert.equal(original.homeyWh,null);
  assert.ok(original.nativeWh>0);
  const a=endpoint(0),b=endpoint(period);
  for(const s of [a,b]){
    s.checkedAt=s.at+=period+2000;
    for(const v of Object.values(s.counters))v.at=s.at;
  }
  const result=daily.record(a,b,[{name:'generated',nativeWh:25,homeyWh:21,differenceWh:4}],'UTC');
  const pv=row(result,'generated');
  assert.equal(pv.nativeWh,original.nativeWh+25);
  assert.equal(pv.comparedNativeWh,25);
  assert.equal(pv.differenceWh,4);
  assert.equal(pv.comparedMs,period);
});

const {saveCheck, recentChecks} = require('../.homeybuild/lib/comparisonHistory');
const {soleComparisonMeter} = require('../.homeybuild/lib/dualCtHomeyEnergyContext');
function localHistory() {
  const store = new Map();
  const device = { getStoreValue:key => store.get(key),
    async setStoreValue(key, value) {
      assert.equal(key,'energyComparisonHistoryV1');
      await new Promise(resolve => setImmediate(resolve));
      store.set(key,structuredClone(value));
    } };
  const repair = () => new CounterComparison(undefined,undefined,r => saveCheck(device,r));
  return {store,device,repair};
}

test('2.18 compares increments only, retains exact signed differences and cannot resume a baseline across restart',async()=>{
  const {device,repair,store}=localHistory();
  const first = repair();
  await run(first,'start',endpoint(0));
  assert.equal(store.size,0);
  assert.equal((await run(repair(),'finish',endpoint(period))).status,'invalid');
  const result=await run(first,'finish',endpoint(period,{chargedWh:300250,chargedTile:300.25}));
  assert.equal(result.saved,true);
  const checked=recentChecks(device)[0];
  assert.equal(checked.start,start);
  assert.equal(checked.end,start+period);
  assert.equal(row(checked,'charged').nativeWh,250);
  assert.equal(row(checked,'charged').homeyWh,250);
  assert.equal(row(checked,'charged').differenceWh,0);
  assert.equal(row(checked,'consumed').status,'native');
  assert.ok(row(checked,'charged').resolutionWh>0);
  assert.doesNotMatch(JSON.stringify(checked),/300250|PRIVATE|1\.2\.3\.4/);
  assert.equal((await run(first,'finish',endpoint(period))).status,'invalid');
  assert.equal(recentChecks(device).length,1);
});

test('coverage, firmware, reset, jump and failed reads are explained without manufacturing another interval',async()=>{
  const {device,repair}=localHistory();
  for (const [state,change] of [['gap',{generation:6}],['gap',{coveredMs:period-2}],['scope',{firmware:'other'}],
    ['unavailable',{samples:0}],['compared',{chargedWh:100,chargedTile:0.1}],['compared',{chargedWh:1000000,chargedTile:1000}]]) {
    const session=repair();
    await run(session,'start',endpoint(0));
    const done=await run(session,'finish',endpoint(period,change));
    assert.equal(done.saved,true);
    assert.equal(recentChecks(device)[0].state,state);
  }
  const [jump,down,failed]=recentChecks(device);
  assert.equal(row(jump,'charged').status,'jump');
  assert.equal(row(down,'charged').status,'decreased');
  assert.equal(failed.rows,undefined);
});

test('history serialises independent finishes, limits retained windows and refuses a corrupt or newer schema',async()=>{
  const {device,store,repair}=localHistory();
  const record=i=>({start:i,end:i+60000,state:'gap',raw:'PRIVATE'});
  assert.ok((await Promise.all(Array.from({length:12},(_,i)=>saveCheck(device,record(i+1))))).every(Boolean));
  assert.deepEqual(recentChecks(device).map(x=>x.start),[12,11,10,9,8,7,6,5]);
  assert.doesNotMatch(JSON.stringify(recentChecks(device)),/PRIVATE/);
  const original = [...store.values()][0];
  original.version=99;
  assert.equal(recentChecks(device),null);
  const session=repair();
  await run(session,'start',endpoint(0));
  const result=await run(session,'finish',endpoint(period));
  assert.equal(result.status,'compared');
  assert.equal(result.saved,false);
  assert.equal([...store.values()][0],original);
  original.version=1;
  device.setStoreValue=async()=>{ throw Error('private store failure'); };
  assert.equal(await saveCheck(device,record(13)),false);
  assert.equal(recentChecks(device)[0].start,12);
});

test('only one included app-owned property source may support the CT1 interval',()=>{
  const meter = (id,driver,role) => ({id,driverId:'homey:app:uk.co.zarb.ecoflow:'+driver,
    data:{sn:id},capabilities:['measure_power'],energyObj:{cumulative:true},
    energyRoleVisibility:'sdk_owned',settings:{property_meter_role:role}});
  const ct=meter('ct','smartmeter_dual_ct_energy','included');
  const old=meter('old','smartmeter','not_included');
  assert.equal(soleComparisonMeter({ct,old},'ct'),true);
  assert.equal(soleComparisonMeter({ct,old},'old'),false);
  for(const role of ['included','unreviewed',null]) {
    old.settings.property_meter_role=role;
    assert.equal(soleComparisonMeter({ct,old},'ct'),false);
  }
  ct.driverId='homey:app:uk.co.zarb.ecoflow:smartmeter_dual_ct_preview';
  assert.equal(soleComparisonMeter({ct},'ct'),false);
  ct.driverId='homey:app:uk.co.zarb.ecoflow:ct2';
  assert.equal(soleComparisonMeter({ct},'ct'),false);
});

test('relay time, impossible negative endpoints and unmeasured Solar cannot supply a matched difference', async()=>{
  for (const edit of [(a,b)=>{a.grid.meter.imported=-1;},(a,b)=>{b.grid.relay=10;},
    (a,b)=>{b.grid.epoch={};},(a,b)=>{b.grid.meter.scope={};},(a,b)=>{b.grid.relay=undefined;a.grid.relay=undefined;}]) {
    const result=await dailyCheck(undefined,edit);
    assert.equal(row(result,'imported').status,'native');
    assert.equal(row(result,'imported').differenceWh,undefined);
  }
  const result=await dailyCheck(undefined,(a,b)=>{b.solar.coveredMs=0;});
  assert.equal(row(result,'generated').status,'native');
});
