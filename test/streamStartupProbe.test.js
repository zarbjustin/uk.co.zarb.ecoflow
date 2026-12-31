'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createStartupProbe} = require('../scripts/stream-startup-probe.cjs');
const {startup} = require('../scripts/stream-reliability.cjs');

function fixture() {
  const device = (id, role, fields) => ({
    id, driverId:'homey:app:uk.co.zarb.ecoflow:' + role, available:true,
    capabilitiesObj:Object.fromEntries(Object.entries(fields).map(([suffix, value]) => ['meter_power' + suffix, {value}])),
  });
  return {
    privateA:device('privateA', 'smartmeter', {'.imported':6,'.exported':7}),
    privateB:device('privateB', 'smartmeter_dual_ct_energy', {'.imported':0,'.exported':1}),
    privateC:device('privateC', 'stream_micro', {'':5}),
    privateD:device('privateD', 'stream_5000_solar', {'':4}),
    privateE:device('privateE', 'stream_5000_system', {'.charged':2,'.discharged':3}),
  };
}

test('probe distinguishes missing objects and null before JSON, keeps valid zero and unavailable totals', () => {
  const devices = fixture();
  const {read, initial} = createStartupProbe(devices);
  assert.deepEqual(initial,[0,1,2,3,4,5,6,7]);
  devices.privateB.available = false;
  devices.privateB.capabilitiesObj['meter_power.exported'].value = null;
  delete devices.privateE.capabilitiesObj['meter_power.charged'];
  devices.privateE.capabilitiesObj['meter_power.discharged'].value = undefined;
  delete devices.privateD.capabilitiesObj;
  devices.privateC.capabilitiesObj.meter_power.value = NaN;
  devices.privateA.capabilitiesObj['meter_power.imported'] = null;
  Object.defineProperty(devices.privateA.capabilitiesObj['meter_power.exported'], 'value', {
    get() { throw Error('private packet'); },
  });
  const sample = read(devices,1);
  assert.deepEqual(sample.states,['present','null','counter-missing','value-missing',
    'capabilities-missing','invalid-value','invalid-counter','read-error']);
  assert.equal(sample.available[0],false);
  assert.deepEqual(sample.counters,[0,null,null,null,null,null,null,null]);
  assert.doesNotMatch(JSON.stringify(sample), /private/);
  assert.equal(startup(initial,[sample]).status,'missing');
});

test('probe refuses absent, duplicate or incomplete baseline and never substitutes a new device', () => {
  const devices = fixture();
  const {read} = createStartupProbe(devices);
  devices.other = {...devices.privateD, id:'other'};
  assert.throws(() => createStartupProbe(devices), /ambiguous/);
  delete devices.privateD;
  assert.equal(read(devices,1).states[4],'device-missing');
  devices.privateC.driverId = devices.other.driverId;
  assert.equal(read(devices,2).states[5],'identity-changed');
  const incomplete = fixture();
  delete incomplete.privateA.capabilitiesObj;
  assert.throws(() => createStartupProbe(incomplete), /incomplete/);
  delete incomplete.privateA;
  assert.throws(() => createStartupProbe(incomplete), /missing/);
});

test('transport errors and eight blank readings remain distinct gaps, neither masks a decrease', () => {
  const devices = fixture();
  const {read,initial} = createStartupProbe(devices);
  const blank = fixture();
  for (const device of Object.values(blank)) device.capabilitiesObj = {};
  const error = read(null,1000);
  const samples = [error,read(blank,4000),read(devices,7000)];
  const review = startup(initial,samples);
  assert.equal(review.failedReads,1);
  assert.equal(review.allMissingPolls,1);
  assert.equal(review.longestGapPolls,2);
  assert.equal(review.status,'returned-with-gap');
  assert.equal(review.lastReturnMs,6000);
  assert.equal(startup(initial,[error]).status,'missing');
  assert.throws(() => startup(initial,[{...error,counters:initial}]), /inconsistent/);
  devices.privateD.capabilitiesObj.meter_power.value = 0;
  assert.equal(startup(initial,[...samples,read(devices,10000)]).status,'decrease');
});

test('an unavailable response can omit every counter without omitting the device or its declarations', () => {
  const devices = fixture();
  const {read,initial} = createStartupProbe(devices);
  for (const d of Object.values(devices)) {
    d.capabilities = Object.keys(d.capabilitiesObj);
    d.available = false;
    d.capabilitiesObj = {};
  }
  const empty = read(devices,3000);
  assert.deepEqual(empty.maps,Array(8).fill('empty'));
  assert.deepEqual(empty.declared,Array(8).fill(true));
  assert.deepEqual(empty.states,Array(8).fill('counter-missing'));
  assert.deepEqual(empty.counters,Array(8).fill(null));
  for (const d of Object.values(devices)) d.capabilitiesObj = {privateOther:{value:0}};
  devices.privateA.capabilities = ['privateOther','meter_power.imported'];
  const partial = read(devices,6000);
  assert.deepEqual(partial.maps,Array(8).fill('populated'));
  assert.deepEqual(partial.declared,[true,true,true,true,true,true,true,false]);
  assert.doesNotMatch(JSON.stringify([empty,partial]), /private|meter_power|driverId|ecoflow/i);
  const old = {at:9000,counters:empty.counters,states:empty.states,available:empty.available};
  const result = startup(initial,[empty,partial,old,read(fixture(),12000)]);
  assert.equal(result.unavailableKeyGaps,3);
  assert.equal(result.emptyMapGaps,1);
  assert.equal(result.populatedMapGaps,1);
  assert.equal(result.stillDeclaredGaps,1);
  assert.equal(result.status,'returned-with-gap');
  assert.equal(result.lastReturnMs,9000);
});

test('invalid maps, entries and throwing metadata stay separate from lost keys and valid zero', () => {
  const devices = fixture();
  const {read,initial} = createStartupProbe(devices);
  devices.privateC.capabilitiesObj = [];
  devices.privateD.capabilitiesObj.meter_power = Object.assign([], {value:0});
  Object.defineProperty(devices.privateB,'capabilities',{get(){throw Error('private metadata');}});
  devices.privateE.capabilities = ['meter_power.charged',null];
  devices.privateA.capabilities = new Array(2);
  const sample = read(devices,1);
  assert.deepEqual(sample.maps,['populated','populated','populated','populated','populated','unknown','populated','populated']);
  assert.deepEqual(sample.states,['present','present','present','present','invalid-counter','invalid-capabilities','present','present']);
  assert.deepEqual(sample.declared,Array(8).fill(null));
  assert.deepEqual(sample.counters,[0,1,2,3,null,null,6,7]);
  assert.doesNotMatch(JSON.stringify(sample), /private|meter_power/);
  assert.equal(read(Object.create(devices),2).states[0],'device-missing');
  const back = fixture();
  back.privateD.capabilitiesObj.meter_power.value = 0;
  assert.equal(startup(initial,[sample,read(back,3)]).status,'decrease');
});

test('incomplete metadata, failed reads, nulls and device replacements never prove an unavailable key gap', () => {
  const {initial,read} = createStartupProbe(fixture());
  const missing = {states:Array(8).fill('counter-missing'),available:Array(8).fill(false),counters:Array(8).fill(null)};
  for (const patch of [{states:new Array(8)}, {available:new Array(8)}, {available:[false]}, {states:Array(8).fill('null')},
    {states:Array(8).fill('identity-changed')}, {counters:initial}, {counters:null,readFailed:true}]) {
    const r = startup(initial,[{...missing,...patch,at:1}]);
    assert.equal(r.unavailableKeyGaps,undefined);
  }
  const devices = fixture();
  for (const d of Object.values(devices)) {
    d.available = false;
    Object.defineProperty(d,'capabilitiesObj',{get(){throw Error('private metadata');}});
  }
  const row = read(devices,1);
  const result = startup(initial,[row]);
  assert.equal(result.unavailableKeyGaps,undefined);
  assert.equal(result.fieldErrorPolls,1);
  assert.equal(result.status,'missing');
  assert.doesNotMatch(JSON.stringify([row,result]),/private/);
});

test('failure to read availability cannot conceal a decrease, including a drop to zero', () => {
  const devices = fixture();
  const { initial, read } = createStartupProbe(devices);
  Object.defineProperty(devices.privateA, 'available', { get() { throw Error('private availability'); } });
  devices.privateA.capabilitiesObj['meter_power.exported'].value = 0;
  const row = read(devices, 1);
  assert.deepEqual(row.available.slice(-2), [null, null]);
  assert.deepEqual(row.counters.slice(-2), [6, 0]);
  assert.equal(startup(initial, [row, read(fixture(), 2)]).status, 'decrease');
  assert.doesNotMatch(JSON.stringify(row), /private/);
});

test('each pair of totals uses one device map, even when a getter returns different snapshots', () => {
  const devices = fixture();
  const { read } = createStartupProbe(devices);
  const ct = devices.privateB;
  let reads = 0;
  const full = ct.capabilitiesObj;
  Object.defineProperty(ct, 'capabilitiesObj', { get: () => ++reads === 1 ? full : {} });
  assert.deepEqual(read(devices, 1).counters.slice(0, 2), [0, 1]);
  assert.equal(reads, 1);
  assert.deepEqual(read(devices, 2).maps.slice(0, 2), ['empty','empty']);
  assert.equal(reads, 2);
});

function comparisonFixture() {
  const devices = fixture();
  for (const d of Object.values(devices)) d.capabilities = Object.keys(d.capabilitiesObj);
  for (const [id, driver] of [['sibling','uk.co.zarb.ecoflow:stream_unit'], ['peer','another.app:m']]) {
    devices[id] = {id, driverId:'homey:app:' + driver, capabilitiesObj:{privateKey:{get value() { throw Error('sensitive'); }}}};
  }
  return devices;
}

function gap(devices) {
  for (const [id, d] of Object.entries(devices)) if (id.startsWith('private')) {
    d.available = false;
    d.capabilitiesObj = {};
  }
}

test('only an in-poll declared empty-map gap compares anonymised peer maps', () => {
  const devices = comparisonFixture();
  const {initial,read} = createStartupProbe(devices);
  assert.equal(read(devices, 1).scope, undefined);
  gap(devices);
  devices.sibling.capabilitiesObj = {};
  const row = read(devices, 2);
  assert.deepEqual(row.scope,{sameApp:'empty',otherApps:'populated'});
  assert.doesNotMatch(JSON.stringify(row), /private|sibling|peer|uk\.co|another|sensitive/);
  devices.peer.capabilitiesObj = {};
  const widespread = read(devices, 3);
  assert.equal(widespread.scope.otherApps, 'empty');
  const report = startup(initial, [row, widespread, read(comparisonFixture(), 4)]);
  assert.equal(report.declaredEmptyMapGaps, 2);
  assert.equal(report.appScopedGaps, 1);
  assert.equal(report.allGroupGaps, 1);
  assert.equal(report.status,'returned-with-gap');
  const partial = { ...row,declared:row.declared.map((v,i)=>i===2?null:v) };
  const later = { ...widespread,maps:Array(8).fill('populated') };
  assert.equal(startup(initial,[partial,later]).declaredEmptyMapGaps,undefined);
});

test('absent, replaced or unreadable peers cannot localise an outage or suppress a total', () => {
  const devices = comparisonFixture();
  const {initial,read} = createStartupProbe(devices);
  gap(devices);
  devices.sibling.capabilitiesObj = {};
  for (const peer of [undefined,{...devices.peer,driverId:'other'}, {...devices.peer,capabilitiesObj:[]},
    {...devices.peer,get capabilitiesObj(){throw Error('private');}}]) {
    const r = read({...devices,peer}, 1);
    assert.equal(r.scope.otherApps,'unknown');
    const summary = startup(initial,[r]);
    assert.equal(summary.appScopedGaps,undefined);
    assert.equal(summary.allGroupGaps,undefined);
    assert.equal(summary.status,'missing');
  }
});

test('a broken metadata field never becomes proof of an empty capability map', () => {
  const devices = comparisonFixture();
  const {initial,read} = createStartupProbe(devices);
  gap(devices);
  devices.privateC.capabilitiesObj = new Date();
  const row=read(devices,1);
  assert.equal(row.maps[5],'unknown');
  assert.equal(startup(initial,[row]).emptyMapGaps,undefined);
});

test('mixed groups, absent baseline peers and unrelated new devices do not establish scope', () => {
  const devices = comparisonFixture();
  devices.peer2 = {...devices.peer,id:'peer2'};
  devices.originallyEmpty = {...devices.peer,id:'originallyEmpty',capabilitiesObj:{}};
  const {read,initial} = createStartupProbe(devices);
  gap(devices);
  devices.sibling.capabilitiesObj = {};
  devices.peer2.capabilitiesObj = {};
  const row = read(devices, 1);
  assert.deepEqual(row.scope, {sameApp:'empty',otherApps:'mixed'});
  assert.equal(startup(initial,[row]).appScopedGaps, undefined);
  devices.peer2.capabilitiesObj = devices.peer.capabilitiesObj;
  assert.equal(read(devices, 2).scope.otherApps, 'populated');
  const isolated = createStartupProbe(fixture()).read(devices, 3);
  assert.deepEqual(isolated.scope, {sameApp:'unknown',otherApps:'unknown'});
  assert.equal(startup(initial,[isolated]).allGroupGaps,undefined);
});

test('no peer value or field is accessed and one broken counter does not conceal its partner', () => {
  const devices = comparisonFixture();
  let touches = 0;
  Object.defineProperty(devices.peer.capabilitiesObj, 'privateKey', {
    get(){ touches++; throw Error('sensitive'); },
  });
  const {initial,read} = createStartupProbe(devices);
  Object.defineProperty(devices.privateA.capabilitiesObj, 'meter_power.imported', {
    get(){ throw Error('sensitive'); },
  });
  devices.privateA.capabilitiesObj['meter_power.exported'].value = 0;
  const row = read(devices,1);
  assert.deepEqual(row.states.slice(-2), ['read-error','present']);
  assert.equal(startup(initial,[row]).status, 'decrease');
  gap(devices);
  assert.equal(read(devices,2).scope.otherApps, 'populated');
  assert.equal(touches, 0);
});

test('all eight numeric values can return long before the five devices are available', () => {
  const before=comparisonFixture();
  const {initial,read}=createStartupProbe(before);
  const offline=comparisonFixture();
  gap(offline);
  offline.sibling.capabilitiesObj={};
  const first=read(offline,10000);
  const waiting=comparisonFixture();
  waiting.privateA.available=waiting.privateC.available=waiting.privateD.available=false;
  const returned=read(waiting,13000);
  waiting.privateA.available=waiting.privateD.available=true;
  const partial=read(waiting,16000);
  const p=startup(initial,[first,returned,partial]);
  assert.equal(p.status,'returned-with-gap');
  assert.equal(p.lastReturnMs,3000);
  assert.equal(p.lastDeclaredGap.allValuesMs,3000);
  assert.equal(p.lastDeclaredGap.allAvailableMs,null);
  assert.equal(p.lastDeclaredGap.readyAtValueReturn,2);
  assert.equal(p.lastDeclaredGap.readyMs.stream_micro,null);
  const result=startup(initial,[first,returned,partial,read(before,58000)]);
  assert.equal(result.lastDeclaredGap.allAvailableMs,48000);
  assert.deepEqual(result.lastDeclaredGap.readyMs,{
    smartmeter_dual_ct_energy:3000,stream_5000_system:3000,stream_5000_solar:6000,stream_micro:48000,smartmeter:6000,
  });
  assert.doesNotMatch(JSON.stringify(result),/private|sibling|another\.app|sensitive/);
});

test('startup cannot combine disjoint availability, assume metadata, or hide a lower reading', () => {
  const before=comparisonFixture();
  const {initial,read}=createStartupProbe(before);
  const blank=comparisonFixture();
  gap(blank);
  const left=comparisonFixture(),right=comparisonFixture();
  left.privateA.available=false;
  right.privateB.available=false;
  const missing=read(before,10000);
  missing.declared[1]=null;
  const polls=[read(blank,1000),read(blank,4000),read(left,6000),read(right,8000),missing,read(null,11000)];
  const p=startup(initial,polls);
  assert.equal(p.lastDeclaredGap.allValuesMs,5000);
  assert.equal(p.lastDeclaredGap.allAvailableMs,null);
  assert.ok(Object.values(p.lastDeclaredGap.readyMs).every(Number.isFinite));
  assert.equal(p.status,'missing');
  before.privateE.capabilitiesObj['meter_power.charged'].value=0;
  const q=startup(initial,[...polls,read(before,12000)]);
  assert.equal(q.status,'decrease');
  assert.equal(q.lastDeclaredGap.allAvailableMs,11000);
  assert.equal(q.drops,1);
});

test('a second declared gap cannot reuse first recovery milestones or borrow evidence from a prior attempt', () => {
  const before=comparisonFixture();
  const {initial,read}=createStartupProbe(before);
  const blank=comparisonFixture();
  gap(blank);
  const rows=[read(blank,1),read(before,2),read(blank,3)];
  const q=startup(initial,rows);
  assert.equal(q.lastDeclaredGap.allValuesMs,null);
  assert.equal(q.lastDeclaredGap.allAvailableMs,null);
  assert.equal(q.lastDeclaredGap.readyAtValueReturn,null);
  assert.equal(q.returns,1);
  assert.equal(q.pending,true);
  assert.equal(startup(initial,[read(null,5)]).lastDeclaredGap,undefined);
});

test('a broken peer read cannot suppress a valid decrease or leak an exception', () => {
  const baseline=comparisonFixture();
  const {read,initial}=createStartupProbe(baseline);
  const changed=comparisonFixture();
  Object.defineProperty(changed,'peer',{get(){throw Error('sensitive');}});
  changed.privateD.capabilitiesObj.meter_power.value=0;
  const q=startup(initial,[read(changed,1)]);
  assert.equal(q.status,'decrease');
  assert.doesNotMatch(JSON.stringify(q),/private|sensitive/);
});

test('ledger evidence, current readiness and visibility remain independent after an empty-map episode',()=>{
  const healthy=comparisonFixture();
  const {read,initial}=createStartupProbe(healthy);
  const blank=comparisonFixture();gap(blank);
  const polls=[read(blank,1000)];
  assert.deepEqual(startup(initial,polls).summary,
    {visibility:'missing',ledger:'unverified',cause:'declared_empty_maps',currentReady:0,allReady:false});
  const sleeping=comparisonFixture();sleeping.privateC.available=false;
  polls.push(read(sleeping,4135));
  assert.deepEqual(startup(initial,polls).summary,
    {visibility:'returned',ledger:'nondecreasing',cause:'declared_empty_maps',currentReady:4,allReady:false});
  const lower=read(healthy,6000);
  const changed=initial.findIndex(n=>n>0);assert.ok(changed>=0);
  lower.counters[changed]=0;
  polls.push(lower,read(healthy,7000));
  const result=startup(initial,polls);
  assert.equal(result.summary.ledger,'decrease');
  assert.equal(result.summary.allReady,true);
  assert.equal(result.status,'decrease');
  assert.equal(startup(initial,[read(null,1)]).summary.cause,'read_failure');
  const zeros=Array(8).fill(0);
  assert.equal(startup(zeros,[{at:4,counters:zeros}]).summary.ledger,'nondecreasing');
});

test('failure to enumerate a plain map cannot conceal a readable counter decrease', () => {
  const devices = comparisonFixture();
  const {initial,read} = createStartupProbe(devices);
  const meter = devices.privateA;
  meter.capabilitiesObj['meter_power.exported'].value = 0;
  meter.capabilitiesObj = new Proxy(meter.capabilitiesObj, {ownKeys(){ throw Error('sensitive'); }});
  const row = read(devices, 1000);
  assert.deepEqual(row.maps.slice(-2), ['unknown','unknown']);
  assert.deepEqual(row.counters.slice(-2), [6,0]);
  assert.equal(startup(initial,[row]).status, 'decrease');
  assert.doesNotMatch(JSON.stringify(row), /private|sensitive/);
});

test('an inherited counter value never fills a blank entry', () => {
  const devices = comparisonFixture();
  const {read} = createStartupProbe(devices);
  devices.privateC.capabilitiesObj.meter_power = Object.create({value:5});
  assert.equal(read(devices, 100).states[5], 'value-missing');
  assert.throws(() => createStartupProbe(devices), /incomplete/);
});

function stamped() {
  const devices = comparisonFixture();
  for (const [id,d] of Object.entries(devices)) if (id.startsWith('private')) {
    for (const field of Object.values(d.capabilitiesObj)) field.lastUpdated = new Date(10000);
  }
  return devices;
}

test('first complete return records per-counter Homey clock evidence without storing timestamps or inferring live power', () => {
  const baseline = stamped();
  const saved = stamped();
  for (const [key,d] of Object.entries(saved)) if (key.startsWith('private')) saved[key] = JSON.parse(JSON.stringify(d));
  const {initial,read} = createStartupProbe(saved);
  const missing = comparisonFixture();
  gap(missing);
  missing.sibling.capabilitiesObj = {};
  const after = stamped();
  after.privateC.available = after.privateD.available = false;
  after.privateA.capabilitiesObj['meter_power.imported'].lastUpdated = new Date(9999);
  after.privateB.capabilitiesObj['meter_power.exported'].lastUpdated = new Date(11111);
  after.privateE.capabilitiesObj['meter_power.charged'].lastUpdated = '2026-02-31T00:00:00.000Z';
  Object.defineProperty(after.privateD.capabilitiesObj.meter_power, 'lastUpdated', {get(){throw Error('sensitive');}});
  const row = read(after, 22268);
  const report = startup(initial,[read(missing,19161),row,read(baseline,25300)]);
  assert.equal(report.lastDeclaredGap.allValuesMs, 3107);
  assert.equal(report.lastDeclaredGap.readyAtValueReturn, 3);
  assert.deepEqual(report.lastDeclaredGap.updatesSinceBaseline,{same:4,newer:1,older:1,unknown:2});
  assert.equal(report.status,'returned-with-gap');
  assert.equal(report.drops, 0);
  assert.doesNotMatch(JSON.stringify([row,report]), /private|sensitive|1970|2026|11111|9999/);
  const invalid = startup(initial,[read(missing,19161),{...row,updates:['sensitive']}]);
  assert.equal(invalid.lastDeclaredGap.updatesSinceBaseline, undefined);
});

test('adjacent transport failures stay in a single interruption, without becoming successful blank snapshots', () => {
  const {initial,read} = createStartupProbe(comparisonFixture());
  const q = startup(initial,[read(null,1),read(undefined,3001),read(comparisonFixture(),6001)]);
  assert.equal(q.returns,1);
  assert.equal(q.failedReads,2);
  assert.equal(q.allMissingPolls,0);
  assert.equal(q.lastReturnMs,6000);
  assert.equal(q.lastDeclaredGap,undefined);
});

test('empty-map polls belong to one episode until all eight return, with failed observations flagged', () => {
  const before = comparisonFixture();
  const { initial, read } = createStartupProbe(before);
  const offline = comparisonFixture();
  gap(offline);
  offline.sibling.capabilitiesObj = {};
  const waiting = comparisonFixture();
  waiting.privateA.available = false;
  const polls = [read(offline, 1000), read(offline, 2000), read(null, 3000), read(waiting, 4000),
    read(null, 5000), read(before, 8000)];
  const result = startup(initial, polls);
  assert.equal(result.declaredGapEpisodes, 1);
  assert.equal(result.lastDeclaredGap.emptyPolls, 2);
  assert.equal(result.lastDeclaredGap.appOnlyPolls, 2);
  assert.equal(result.lastDeclaredGap.failedBeforeValues, 1);
  assert.equal(result.lastDeclaredGap.failedBeforeReady, 2);
  assert.equal(result.lastDeclaredGap.waitAfterValuesMs, 4000);
  assert.equal(result.status, 'returned-with-gap');
  const second = startup(initial, [...polls, read(offline, 9000)]);
  assert.equal(second.declaredGapEpisodes, 2);
  assert.equal(second.lastDeclaredGap.emptyPolls, 1);
  assert.equal(second.status, 'missing');
});

test('numeric return per device is distinct from readiness, and later short gaps cannot hide earlier ones',()=>{
  const before=comparisonFixture();
  const {initial,read}=createStartupProbe(before);
  const offline=comparisonFixture();gap(offline);
  const partial=read(before,3000);partial.counters[5]=null;
  const r=startup(initial,[read(offline,1000),partial,read(before,7000),read(offline,8000),read(before,10000)]);
  assert.equal(r.longestDeclaredReturnMs,6000);
  assert.equal(r.lastDeclaredGap.allValuesMs,2000);
  const first=startup(initial,[read(offline,1000),partial,read(before,7000)]);
  assert.equal(first.lastNumericReturnMs.stream_micro,6000);
  assert.equal(first.lastNumericReturnMs.smartmeter,2000);
  assert.equal(first.drops,0);
});

test('the same Homey observation compares identically before and after SDK timestamp conversion', () => {
  const devices = fixture();
  const at = Date.UTC(2026, 11, 31);
  for (const d of Object.values(devices)) {
    for (const field of Object.values(d.capabilitiesObj)) field.lastUpdated = new Date(at).toISOString();
  }
  const {read} = createStartupProbe(devices);
  const raw = structuredClone(devices);
  const sdk = structuredClone(devices);
  let i = 0;
  for (const [id,d] of Object.entries(raw)) {
    for (const [cap,field] of Object.entries(d.capabilitiesObj)) {
      field.lastUpdated = at + (i++ % 3) - 1;
      sdk[id].capabilitiesObj[cap].lastUpdated = new Date(field.lastUpdated);
    }
  }
  assert.deepEqual(read(raw,at+100),read(sdk,at+100));
  assert.deepEqual(read(sdk,at+100).updates.sort(),['newer','newer','older','older','older','same','same','same']);
});

test('invalid numeric times and ambiguous seconds cannot become evidence or hide valid counters', () => {
  const raw = fixture();
  raw.privateB.capabilitiesObj['meter_power.imported'].lastUpdated = new Date(Date.UTC(2026,0));
  const {read} = createStartupProbe(raw);
  for (const t of [0, -1, NaN, Infinity, Date.UTC(2026,0)/1000, '1798675200000', true,
    Date.UTC(2026,0)+0.5, Number.MAX_SAFE_INTEGER, {valueOf(){throw Error('private');}}]) {
    raw.privateB.capabilitiesObj['meter_power.imported'].lastUpdated = t;
    const row = read(raw,Date.UTC(2026,1));
    assert.equal(row.updates[0],'unknown');
    assert.equal(row.counters[0],0);
  }
});
