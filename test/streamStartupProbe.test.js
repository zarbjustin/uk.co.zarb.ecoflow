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
