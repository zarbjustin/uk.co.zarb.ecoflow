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
