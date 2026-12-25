'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { settingsOverview } = require('../.homeybuild/lib/settingsOverview');

function fakeDevice(id, caps) {
  return {
    getId: () => { throw Error('no id ' + id); },
    getAvailable: () => true,
    getSetting: () => undefined,
    hasCapability: (c) => c in caps,
    getCapabilityValue: (c) => caps[c],
  };
}

function mockHomey(devices) {
  const map = new Map();
  for (const d of devices) {
    if (!map.has(d._driver)) map.set(d._driver, []);
    map.get(d._driver).push(d);
  }
  return {
    drivers: {
      getDriver: (id) => ({
        getDevices: () => map.get(id) || [],
      }),
    },
  };
}

test('returns correct counters for known drivers', () => {
  const d1 = Object.assign(fakeDevice('m1', { 'meter_power.imported': 10, 'meter_power.exported': 0 }), { _driver: 'smartmeter' });
  const d2 = Object.assign(fakeDevice('s1', { 'meter_power.charged': 5, 'meter_power.discharged': NaN }), { _driver: 'stream_5000_system' });
  const d3 = Object.assign(fakeDevice('u1', { 'meter_power': 99 }), { _driver: 'stream_5000_unit' });
  const r = settingsOverview(mockHomey([d1, d2, d3]));
  assert.equal(r.partial, false);
  const byId = Object.fromEntries(r.devices.map((d) => [d.driver, d]));
  assert.deepEqual(byId.smartmeter.counters, { expected: 2, present: 2 });
  assert.deepEqual(byId.stream_5000_system.counters, { expected: 2, present: 1 });
  assert.equal(byId.stream_5000_unit.counters, undefined);
});

test('throws in counter getter sets partial and retains others', () => {
  const bad = {
    getId: () => 'x', getAvailable: () => true, getSetting: () => undefined,
    hasCapability: () => true,
    getCapabilityValue: () => { throw new Error('boom'); },
    _driver: 'smartmeter',
  };
  const ok = Object.assign(fakeDevice('y', { 'meter_power.imported': 1, 'meter_power.exported': 2 }), { _driver: 'smartmeter' });
  const r = settingsOverview(mockHomey([bad, ok]));
  assert.equal(r.partial, true);
  assert.equal(r.devices.length, 2);
  assert.deepEqual(r.devices[0].counters,{expected:2,present:0});
  assert.doesNotMatch(JSON.stringify(r),/boom/);
  const good = r.devices.find((d) => d.counters && d.counters.present === 2);
  assert.ok(good);
});

const { mainConfiguration } = require('../.homeybuild/lib/settingsSystems');
const row = (value, ageSec = 1, stale = false) => ({value, ageSec, stale});
const config = values => ({source:'captured_app_protocol',scope:'subscription_source',values});
const binding = (anchor,main = anchor) => ({main,anchor,firmware:'1.2.3.4',configuration:config({
  mode:row('custom'), maxGridOutputW:row(0), backupReserveEnabled:row(false),
})});
const current = (source,ageSec=0) => ({source,value:0,ageSec,validMs:1000});
function paired(key, main = key) {
  return {
    ...fakeDevice(key,{'meter_power.charged':0,'meter_power.discharged':3.755}),
    _driver:'stream_5000_system', getName:()=> 'House',
    getSetting:k=> k === 'local_monitoring_enabled', settingsEvidence:()=>binding(key,main),
    getLocalMonitoring:()=>({status:'ready',readings:{
      systemSoc:current('local'),systemBatteryW:current('app',2),systemGridW:current('local',20),
      systemPvW:current('solar',1),systemLoadW:current('local'),
    }}),
    getSystemOverview(){ throw Error('unexpected remote request'); },
  };
}
const inventory = devices=>settingsOverview(mockHomey(devices));

test('fresh settings are allowlisted separately, zero survives and unknown tasks never become disabled',()=>{
  const task = {enabled:true,startMinute:1390,endMinute:370,chargeW:0,slot:10,secret:'PRIVATE'};
  const r = mainConfiguration(config({
    mode:row('custom'),backupReserveEnabled:row(false),backupReservePct:row(0),minDischargeSocPct:row(5),
    maxChargeSocPct:row(100,1201),maxGridInputW:row(1000,0,true),maxGridOutputW:row(0,1200),
    tasks:row([task,{enabled:false,chargeW:400}]),secret:row('PRIVATE'),
  }));
  assert.deepEqual(r.settings,{mode:'custom',reserve:false,level:0,lower:5,output:0,
    tasks:[{startMinute:1390,endMinute:370,chargeW:0,dischargeW:undefined}]});
  assert.equal(r.oldestSec,1200);
  assert.equal(r.expired,true);
  assert.equal(mainConfiguration({...config({}),scope:'unit'}),null);
  for(const bad of [undefined,null,row([{...task,startMinute:1440}]),row(Array(33).fill(task)),row([task],0,true)]) {
    assert.equal(mainConfiguration(config({tasks:bad})).settings.tasks,undefined);
  }
  assert.deepEqual(mainConfiguration(config({tasks:row([])})).settings.tasks,[]);
});

test('availability does not determine counter visibility and no private values escape',()=>{
  const rows = [null,NaN,Infinity,undefined,'0',-1,0,9331.71].map(n => ({
    ...fakeDevice('private', {meter_power:n}), _driver:'stream_micro',getAvailable:()=>false,
  }));
  const result=inventory(rows);
  assert.deepEqual(result.devices.map(d=>d.counters.present),[0,0,0,0,0,0,1,1]);
  assert.doesNotMatch(JSON.stringify(result),/9331|private/);
});

test('independent systems, member pairing and per-field sources never disclose private binding data',()=>{
  const a=paired('ES21TEST0001','ES21TEST0002'), b=paired('ES22TEST0003');
  const monitor=(sn,main)=>({...paired(sn,main),_driver:'stream_5000_unit'});
  b.getName=()=> 'Office';
  b.getSetting=()=>true;
  b.getLocalMonitoring=()=>{throw Error('not selected');};
  b.getReadingDiagnostics=()=>({measure_battery:{ageSec:4,stale:false},measure_power:{ageSec:0,stale:true}});
  const has=b.hasCapability;
  b.hasCapability=k=>['measure_battery','measure_power'].includes(k) || has(k);
  b.getCapabilityValue=()=>0;
  const result=inventory([a,b,monitor('ES21TEST0001','ES21TEST0002'),
    monitor('ES21TEST0002','ES21TEST0002'),monitor('ES22TEST0003','ES22TEST0003')]);
  assert.equal(result.partial,false);
  const [house,office]=result.devices;
  assert.equal(house.link,'member');
  assert.equal(house.model,'STREAM 5000');
  assert.deepEqual(house.monitors.map(m=>m.role),['member','main']);
  assert.equal(office.monitors.length,1);
  assert.equal(office.link,'main');
  assert.equal(office.label,'Office');
  assert.deepEqual(house.widget.fields,{
    systemSoc:{source:'local',ageSec:0},systemBatteryW:{source:'app',ageSec:2},systemPvW:{source:'solar',ageSec:1},
  });
  assert.deepEqual(office.widget.fields,{systemSoc:{source:'cloud',ageSec:4}});
  assert.doesNotMatch(JSON.stringify(result),/ES2[12]|3\.755|secret|raw|TEST/);
});

test('duplicate main, unavailable and unsafe labels stay unverified',()=>{
  const a=paired('ES21TEST0001'), b=paired('ES21TEST0002','ES21TEST0001');
  a.getName=()=> 'ES21TEST0001'; b.getName=()=> '<b>PRIVATE</b>';
  const result=inventory([a,b]);
  assert.ok(result.devices.every(d=>d.conflict && !d.config && !d.link && !d.widget && !d.label));
  b.getAvailable=()=>false;
  assert.equal(inventory([b]).devices[0].config,undefined);
});

test('original STREAM settings use verified original binding, stale readings stay hidden',()=>{
  const device={...fakeDevice('test',{charge_limit:100,discharge_limit:0,operating_mode:'ai',backup_reserve_soc:10}),
    _driver:'stream',energyReporter:()=> 'PRIVATE',getReadingDiagnostics:()=>({
      charge_limit:{stale:true},discharge_limit:{stale:false},operating_mode:{stale:false},
    })};
  assert.deepEqual(inventory([device]).devices[0].config.settings,{lower:0,mode:'ai'});
  device.energyReporter=()=>undefined;
  assert.equal(inventory([device]).devices[0].config,undefined);
});

test('every Energy driver reports its own total count, including original Solar and direct CT1 at zero',()=>{
  const app=require('../app.json');
  const devices=app.drivers.map(driver=>{
    const counters=driver.capabilities.filter(key=>key==='meter_power'||key.startsWith('meter_power.'));
    const caps=Object.fromEntries(counters.map(k=>[k,0]));
    return {...fakeDevice('never display',caps),_driver:driver.id,settingsMeterSource:()=> 'direct'};
  });
  const result=inventory(devices);
  assert.equal(result.partial,false);
  for(const d of result.devices) {
    const n=app.drivers.find(x=>x.id===d.driver).capabilities.filter(k=>/^meter_power(?:\.|$)/.test(k)).length;
    assert.deepEqual(d.counters,n?{expected:n,present:n}:undefined,d.driver);
    assert.equal(d.source,d.driver==='smartmeter_dual_ct_energy'?'direct':undefined);
  }
});

test('a throwing import getter preserves a valid export and withholds private errors, names and stale sources',()=>{
  const m={_driver:'smartmeter_dual_ct_energy',getAvailable:()=>false,getSetting:()=> 'not_included',
    getName:()=> 'Private@example.invalid', hasCapability:()=>true, settingsMeterSource:()=> 'linked',
    getCapabilityValue:key=>{ if(key.endsWith('imported'))throw Error('PRIVATE'); return 0; }};
  const result=inventory([m]);
  assert.equal(result.partial,true);
  assert.deepEqual(result.devices[0].counters,{expected:2,present:1});
  assert.equal(result.devices[0].role,'not_included');
  assert.equal(result.devices[0].source,undefined);
  assert.doesNotMatch(JSON.stringify(result),/private/i);
});
