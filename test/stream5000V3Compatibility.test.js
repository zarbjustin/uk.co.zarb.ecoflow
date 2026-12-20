'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sn = 'ES21SYNTHETIC001';
const timestamp = '2026-12-20T11:45:00.075Z';
const time = Date.parse(timestamp);
const reply = data => ({
  requestId:'synthetic',message:'success',data:{sn,timestamp,online:1,batterySoc:0,...data},
});

test('offline V3 qualification retains signs and zeros, excludes unrelated or ambiguous fields',async()=>{
  const {inspectV3Telemetry:inspect}=await import('../scripts/stream5000-v3-compatibility.mjs');
  for (const serial of [sn,'ES22SYNTHETIC001']) {
    const values={batteryPower:-355.5,gridPower:-20,loadPower:0,solarPower:140,
      batterySoc:0,maxChargePower:0,maxDischargePower:2200};
    assert.deepEqual(inspect(reply({sn:serial,...values,extra:'PRIVATE',batteryCapacity:5000,
      powerStorageState:1,lifetimeChargeEnergy:32}),serial,time+29999), {ageMs:29999,values});
  }
  assert.deepEqual(inspect(reply({solarPower:-1,loadPower:Infinity,gridPower:'0',batterySoc:1.2,
    maxChargePower:-2,maxDischargePower:1.5,batteryPower:0}),sn,time),{ageMs:0,values:{batteryPower:0}});
});

test('offline V3 qualification rejects last-known, stale, foreign and ambiguous responses',async()=>{
  const {inspectV3Telemetry:inspect}=await import('../scripts/stream5000-v3-compatibility.mjs');
  for (const data of [{online:0},{online:true},{online:'1'},{sn:'ES21SYNTHETIC002'},{timestamp:null},
    {timestamp:'2026-02-30T11:45:00Z'},{timestamp:'invalid'},{batterySoc:101}]) {
    assert.equal(inspect(reply(data),sn,time),null);
  }
  for (const now of [NaN,time-1,time+30000]) assert.equal(inspect(reply({}),sn,now),null);
  assert.equal(inspect({...reply({}),message:'error'},sn,time),null);
  assert.equal(inspect({'sysEnergyStreamReport-bpSoc':0},sn,time),null);
});
