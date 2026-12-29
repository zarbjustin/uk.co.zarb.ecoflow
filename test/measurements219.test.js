'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PackChecks } = require('../.homeybuild/lib/packChecks');
const { UnitChannels, comparePanels, resetChannels, recordChannel, unitSnapshot } = require('../.homeybuild/lib/unitChannels');
const { PropertyAdvice, circuitView, sameReceiptPhases } = require('../.homeybuild/lib/propertyAdvice');

const T = 1800000000000;
const health = (n = 2, grid = 'onGrid', firmware = '1.1.7.34') => ({
  firmware, expected:3,online:2,grid, packs:n === null ? null : [99,87].slice(0,n),
  slotSoc:[0,79],coolest:12,warmest:16,systemFaults:0,mainErrors:1,
});

test('health scope is per main, firmware and membership, with no anonymous slot history', () => {
  const o = new PackChecks();
  const first=o.observe('A', health(), T);
  assert.deepEqual(first.slots,[{soc:0,health:99},{soc:79,health:87}]);
  assert.equal(first.faults,0);
  assert.equal(first.event,undefined);
  const second=o.observe('A',{...health(),packs:[87,99],slotSoc:[79,0]},T+5000);
  assert.equal(second.slots[0].health,87);
  assert.equal(second.slots[0].soc,79);
  assert.equal(o.observe('A',health(1),T+10000).loss,false);
  assert.equal(o.observe('A',health(1),T+69999).loss,false);
  assert.equal(o.observe('A',health(1),T+70000).loss,true);
  assert.equal(o.observe('A',health(1),T+80000).loss,false);
  assert.equal(o.observe('A',health(),T+90000).restored,true);
  assert.equal(o.observe('A',health(),T+100000).restored,false);
  assert.equal(o.observe('B',health(1),T+110000).peak,1);
  assert.equal(o.observe('B',health(1,'offGrid','1.1.8.15'),T+120000).event,undefined);
  assert.equal(o.observe('B',health(1,'onGrid','bad'),T+130000),undefined);
});
test('grid transitions need known observations without an interruption',()=>{
  const o=new PackChecks();
  o.observe('A',health(),T);
  assert.equal(o.observe('A',health(1,'offGrid'),T+1000).event,'offGrid');
  assert.equal(o.observe('A',health(1,'offGrid'),T+2000).event,undefined);
  assert.equal(o.observe('A',health(null,null),T+3000).grid,null);
  assert.equal(o.observe('A',health(1,'onGrid'),T+4000).event,undefined);
  assert.equal(o.observe('A',health(1,'offGrid'),T+304000).event,undefined);
  o.reset();
  assert.equal(o.observe('A',health(1,'onGrid'),T+305000).event,undefined);
});
test('invalid slots, contradictory unit counts and temperatures do not invent data',()=>{
  const o=new PackChecks();
  const a=o.observe('A',{...health(),slotSoc:[101,null],packs:[-1,50],online:0,warmest:3},T);
  assert.deepEqual(a.slots,[{soc:null,health:null},{soc:null,health:50}]);
  assert.equal(a.low,null);assert.equal(a.online,null);
  assert.deepEqual(o.observe('A',health(0),T+1).slots,[]);
  assert.equal(o.observe('A',health(null),T+2).slots,null);
});

const ports={first:1,second:2,exposure:'matched'};
const pv='stream_unit_power_pv';
function run(a=300,b=30,offset=0) {
  const o=new UnitChannels();
  for(let i=0;i<=300;i+=10){
    const t=T+i*1000;
    o.accept(pv+1,a,t,t);
    o.accept(pv+2,b,t+offset,t+offset);
  }
  return o;
}
test('a five minute matched pair issues one advisory and per-input Wh are estimates only',()=>{
 const u=run();
 assert.deepEqual(u.compare(ports,T+300000),{first_w:300,second_w:30,weaker_input:2,held_seconds:300,advisory:true});
 assert.equal(u.compare({...ports,first:2,second:1},T+300001).advisory,false);
 const [one,two]=u.snapshot(T+300001);
 assert.ok(Math.abs(one.wh-25)<1e-8);
 assert.ok(Math.abs(two.wh-2.5)<1e-8);
 assert.equal(one.seconds,300);
 assert.throws(()=>u.compare(ports,T+330000));
 u.accept(pv+1,300,T+340000,T+340000);
 u.accept(pv+2,1,T+340000,T+340000);
 assert.equal(u.compare(ports,T+340000).held_seconds,0);
 assert.equal(u.snapshot(T+340000)[0].wh,null);
});
test('shade, missing port, zero, low-light, unmatched receipts and invalid pairs suppress advice',()=>{
 assert.equal(run().compare({...ports,exposure:'shade'},T+300000).advisory,false);
 assert.equal(run(80,3).compare(ports,T+300000).advisory,false);
 const z=run(300,0);
 assert.equal(z.compare(ports,T+300000).advisory,false);
 assert.equal(z.snapshot(T+300000)[1].watts,0);
 assert.throws(()=>run(300,30,2001).compare(ports,T+302001));
 for(const key of [{second:1},{first:5},{first:'1'},{exposure:'true'}])assert.throws(()=>run().compare({...ports,...key},T+300000));
 const a=run();a.accept(pv+2,null,T+301000,T+301000);assert.throws(()=>a.compare(ports,T+301000));
 const b=run();b.accept(pv+1,302,T+301000,T+301000);assert.throws(()=>b.compare(ports,T+301000));
});
test('a physical outlet is not generation or a second consumption source, relinking drops history',()=>{
 const device={getAvailable:()=>true};
 const now=Date.now();
 recordChannel(device,'stream_5000_socket_power',100,now);
 assert.deepEqual(unitSnapshot(device,now),[{solar:false,index:0,watts:100,state:null,ageSec:0,wh:null,seconds:0}]);
 recordChannel(device,'onoff.ac1',false,now);
 assert.equal(unitSnapshot(device,now)[0].state,false);
 assert.throws(()=>comparePanels({device,...ports}));
 recordChannel(device,pv+1,200,now);recordChannel(device,pv+2,215,now);
 assert.equal(comparePanels({device,...ports}).first_w,200);
 resetChannels(device);assert.throws(()=>comparePanels({device,...ports}));
 assert.equal(unitSnapshot(device,now),undefined);
});
const direct=(value,at=T,epoch=1)=>({at,value,until:at+30000,epoch});
const ref=(now,source='p1')=>({source,scope:'whole_property',watts:100,sign:'import_positive',observed:now/1000,expires:30});
test('independent readings have a bounded matched duration, fresh reference and separate EV budget',()=>{
 const o=new PropertyAdvice();
 for(let i=0;i<=6;i++){
   const t=T+i*10000;
   o.compare(ref(t),direct(3200,t),t,'grid');
 }
 const now=T+60000;
 const a=direct(3200,now);
 o.compare({...ref(now,'evse'),scope:'inside_property',limit:4000,watts:2500},a,now,'ev');
 const {reference,ev}=o.view(a,now);
 assert.deepEqual(reference,{source:'p1',difference:3100,age:0,samples:7,covered:60,held:60});
 assert.equal(ev.headroom,800);
 assert.equal(o.view(undefined,now),undefined);
 assert.equal(o.view(direct(3200,now,2),now),undefined);
 assert.equal(o.view(direct(3200,now+30000),now+30000),undefined);
 o.compare(ref(now+1000,'tibber'),direct(3200,now+1000),now+1000,'grid');
 assert.equal(o.view(direct(3200,now+1000),now+1000).reference.held,0);
 assert.throws(()=>o.compare(ref(now+2000),undefined,now+2000,'grid'));
 o.reset();assert.equal(o.view(a,now),undefined);
});
test('a repeated direct receipt, a gap, a sign flip or a new route cannot extend a discrepancy',()=>{
 const o=new PropertyAdvice();
 const sample=(dt,w,epoch=1,delta=0)=>{
   const a=direct(w,T+dt-delta,epoch);
   o.compare(ref(T+dt),a,T+dt,'grid');
   return o.view(a,T+dt).reference.held;
 };
 assert.equal(sample(0,600),0); assert.equal(sample(1000,700),1);
 assert.equal(sample(2000,700,1,1000),0); assert.equal(sample(3000,-500),0);
 assert.equal(sample(4000,-500,2),0); assert.equal(sample(34000,-500,2),0);
});
test('CT2 needs a declared circuit, live delivery and direction, opposite signs warn',()=>{
 assert.throws(()=>circuitView('unknown',direct(100),T));
 assert.throws(()=>circuitView('battery',undefined,T));
 assert.throws(()=>circuitView('load',direct(50),T+30000));
 assert.equal(circuitView('load',direct(-50),T).unexpected,true);
 assert.equal(circuitView('generation',direct(-50),T).supply_w,50);
 assert.equal(circuitView('battery',direct(0),T).unexpected,false);
});
test('only a matched signed net and one packet qualify phase observations',()=>{
 const rows=new Map([800,-300,0].map((value,i)=>['dual_ct_preview_power.a_p'+(i+1),{at:T,value}]));
 assert.deepEqual(sameReceiptPhases(rows,direct(500),T),[800,-300,0]);
 assert.equal(sameReceiptPhases(rows,direct(1100),T),undefined);
 rows.get('dual_ct_preview_power.a_p1').at=T-1;
 assert.equal(sameReceiptPhases(rows,direct(500),T),undefined);
});
