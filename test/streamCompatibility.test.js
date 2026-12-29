'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {classifySupport,rememberSupport,supportSnapshot}=require('../.homeybuild/lib/streamCompatibility');
const {registerLocalSupport}=require('../.homeybuild/lib/stream5000LocalRepair');
const {summaryData}=require('../widgets/stream_common');
const {SolarProgress,observeProjection}=require('../.homeybuild/lib/solarProgress');
const sn='ES21PRIVATE1234';
const check=()=>({showSystem:true,rows:[
  {key:'role',value:'main',status:'read'},
  {key:'firmware',value:'1.1.8.15',status:'read'},
  {key:'input1',value:4567,status:'read'},
  {key:'soc',value:0,status:'read'},
  {key:'battery',value:999,status:'unsupported'},
  {key:'grid',status:'invalid',value:65535},
  {key:'load',status:'unverified'},
  {key:'group',status:'read',value:'PRIVATE'},
  {key:'rogue',status:'read',value:'192.168.1.1'},
],peer:'private@example.invalid'});

test('offline firmware report is model and role specific, numeric zero stays a read and unknowns never authorise writes',()=>{
  const r=classifySupport(sn,check());
  assert.equal(r.model,'es21');
  assert.equal(r.role,'main');
  assert.equal(r.firmware,'1.1.8.15');
  assert.deepEqual([r.fields.input1,r.fields.soc,r.fields.battery,r.fields.grid,r.fields.load,r.fields.charged],
    ['read','read','unsupported','invalid','unverified','untested']);
  assert.doesNotMatch(JSON.stringify(r),/PRIVATE|192\.|example|65535|999|4567|write|group|rogue/i);
  const m=check(); m.rows[0].value='member'; m.showSystem=false;
  const ac=classifySupport('ES22PRIVATE1234',m);
  assert.equal(ac.role,'member');
  assert.equal(ac.fields.input1,undefined);
  assert.equal(classifySupport('ES300000',m),undefined);
  m.rows[1].value='255.255.255.255';
  assert.equal(classifySupport(sn,m).fields.firmware,'invalid');
  m.rows.push({key:'soc',status:'read'});
  assert.equal(classifySupport(sn,m).fields.soc,'untested');
});

test('partial timeout retains its failure category and expires at five minutes, invalid time or firmware change',()=>{
  const d={};
  rememberSupport(d,sn,{...check(),stopped:'timeout'},10);
  const r=supportSnapshot(d,11);
  assert.equal(r.status,'timeout');
  r.fields.grid='read';
  assert.equal(supportSnapshot(d,299999).fields.grid,'invalid');
  for(const [now,fw] of [[300010],[9],[20,'1.1.8.16']]){
    const v=supportSnapshot(d,now,fw);
    assert.equal(v.status,'expired');
    assert.equal(v.fields,undefined);
  }
  assert.equal(supportSnapshot({},12),undefined);
});

test('Repair adds no network call, does not retry a timed out read and protects a changed identity',async t=>{
  const api=require('../.homeybuild/lib/stream5000LocalComparison');
  let calls=0, handler, current=sn;
  const d={getData:()=>({sn:current})};
  const m=t.mock.method(api,'checkLocalStream5000',async()=>{calls++;return check();});
  registerLocalSupport({}, {setHandler:(k,f)=>{assert.equal(k,'check_local_support');handler=f;}},d);
  assert.equal(calls,0);
  await handler('private');
  assert.equal(supportSnapshot(d,Date.now()).status,'checked');
  m.mock.mockImplementation(async()=>{calls++;throw Error('timeout');});
  assert.deepEqual(await handler('private'),{error:'timeout'});
  assert.equal(supportSnapshot(d,Date.now()).status,'timeout');
  m.mock.mockImplementation(async()=>{calls++;current='ES22PRIVATE1234';return check();});
  assert.deepEqual(await handler('private'),{error:'identity'});
  assert.equal(supportSnapshot(d,Date.now()).status,'identity');
  assert.equal(calls,3);
});

test('Energy Summary and System Health disclose only bounded results for the selected tile',()=>{
  const device={getId:()=> 'a',getName:()=> 'Battery',getSetting:()=>true,
    getLocalMonitoring:()=>({source:'local',validMs:1000}),energyWatch:{view:()=>({})},
    widgetCheckSummary:()=>({checked:'compared',matched:4,lost:2,returned:1,raw:'SECRET'})};
  const homey={drivers:{getDriver:id=>({getDevices:()=>id==='stream_5000_system'?[device]:[]})}};
  const report=()=>summaryData(homey,{deviceId:'a'});
  assert.equal(report().matched,4);
  assert.equal(report().returned,1);
  assert.doesNotMatch(JSON.stringify(report()),/SECRET/);
  device.widgetCheckSummary=()=>({checked:'compared',matched:6,lost:2,returned:4});
  assert.equal(report().matched,undefined);
  assert.equal(report().lost,undefined);
  device.widgetCheckSummary=()=>{throw Error('SECRET');};
  assert.equal(report().ok,true);
});

test('Solar readback distinguishes a lost write, rounded display, confirmed update and later re-anchor',()=>{
  const p=new SolarProgress();
  p.accepted(10,0.01,10);
  observeProjection(p,{getCapabilityValue(){throw Error('private');}},1.01);
  assert.equal(p.snapshot(20,100).failed,true);
  p.readback(1.0001,1,30);
  assert.equal(p.snapshot(40,100).status,'precision');
  assert.equal(p.snapshot(40,100).confirmedSec,null);
  p.readback(1.01,1.01,50);
  assert.equal(p.snapshot(1050,100).confirmedSec,1);
  assert.equal(p.snapshot(1050,100).status,'expired');
  p.accepted(2000,50);
  assert.equal(p.snapshot(2010,100).status,'anchor');
});
