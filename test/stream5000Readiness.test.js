'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { linkedComparison } = require('../.homeybuild/lib/stream5000Comparison');
const at = 20000000, last = at+4000, main = 'ES21SYNTHETIC001';
function sample() {
  const values = {
    point:0,pointAfter:0,connection:'onGrid',faults:0,soc:35,floor:10,ceiling:90,reserve:100,
    availableCharge:700,availableDischarge:700,chargeLimit:500,dischargeLimit:500,
    inverterInput:600,inverterOutput:600,portInput:500,portOutput:500,meterInput:500,meterOutput:500,
    battery:130,load:100,firmware:'1.1.7.34',
  };
  return {at,last,values,receipts:{firmwareStart:at,...Object.fromEntries(Object.keys(values).map(k=>[k,last]))},
    version:values.firmware,loadStatus:'unverified',groupKey:'a'.repeat(64),model:'ES21'};
}
function read(s,now=last) {
  return linkedComparison(s,main,{},undefined,null,now).readiness;
}
test('all positive values never grant control or infer independent evidence, permission or backup',()=>{
  const r=read(sample());
  assert.equal(r.decision,'hold');
  assert.equal(r.evaluatedAt,last);
  for (const key of ['selector','main','grid','faults','charge','discharge','levels']) {
    assert.equal(r.checks[key].status,'verified');
    assert.equal(r.checks[key].observedAt,last);
  }
  for(const key of ['load','target','backup','members','stability','measurement','tasks','recovery']){
    assert.equal(r.checks[key].status,'unknown');
    assert.equal(r.checks[key].observedAt,null);
  }
  assert.doesNotMatch(JSON.stringify(r),/SYNTHETIC|groupKey|serial|aaaaaaaaa/);
});
test('a zero, sentinel or stale field affects only its own direction and cannot create a pass',()=>{
  for(const [key,other,fields] of [
    ['charge','discharge',['availableCharge','chargeLimit','inverterInput','portInput','meterInput']],
    ['discharge','charge',['availableDischarge','dischargeLimit','inverterOutput','portOutput','meterOutput']],
  ]) for(const field of fields){
    const s=sample();
    s.values[field]=0;
    s.receipts[field]=at;
    assert.deepEqual(read(s).checks[key],{status:'failed',reason:'zero',observedAt:at});
    assert.equal(read(s).checks[other].status,'verified');
    for(const invalid of [null,undefined,at-1,last+1,at+0.5,NaN]){
      s.receipts[field]=invalid;
      assert.equal(read(s).checks[key].status,'unknown');
    }
    s.receipts[field]=last;
    for (const bad of [null,-1,NaN,Infinity,0.5,field.startsWith('available')?65535:0xffffffff]) {
      s.values[field]=bad;
      assert.equal(read(s).checks[key].status,'unknown');
    }
  }
});
test('scope, faults, selected point and load are distinct, stale or untrusted observations withheld',()=>{
  for (const [key,value,row,status] of [['faults',1,'faults','failed'],['faults',65535,'faults','unknown'],
    ['connection','offGrid','grid','failed'],['connection',null,'grid','unknown'],['point',1,'selector','failed'],
    ['pointAfter',1,'selector','failed'],['point',65535,'selector','unknown'],['floor',60,'levels','failed'],
    ['soc',null,'levels','unknown'],['ceiling',0,'levels','failed']]){
    const s=sample(); s.values[key]=value;
    assert.equal(read(s).checks[row].status,status);
    s.receipts[key]=null;
    assert.equal(read(s).checks[row].status,'unknown');
  }
  for (const invalid of ['1.2.3.999','0.0.0.0','255.255.255.255','private','01.2.3.4']) {
    const s=sample();
    s.version=s.values.firmware=invalid;
    assert.equal(read(s).firmware,null);
    assert.equal(read(s).checks.main.status,'unknown');
  }
  const s=sample();
  s.loadStatus='invalid';
  assert.equal(read(s).checks.load.status,'failed');
  s.receipts.load=at-1;
  assert.equal(read(s).checks.load.status,'unknown');
  s.receipts.firmwareStart=last+1;
  assert.equal(read(s).checks.main.status,'unknown');
  assert.throws(()=>read(s,at+8000),/unavailable/);
  assert.throws(()=>read(s,last-1),/unavailable/);
});
test('grouped checks use the latest participating field time, never the end of the read',()=>{
  const s=sample();
  for(const key of Object.keys(s.receipts)) s.receipts[key]=at;
  s.receipts.meterInput=at+41;
  s.receipts.inverterOutput=at+43;
  s.receipts.floor=at+47;
  s.receipts.firmware=last;
  const r=read(s);
  assert.equal(r.checks.charge.observedAt,at+41);
  assert.equal(r.checks.discharge.observedAt,at+43);
  assert.equal(r.checks.levels.observedAt,at+47);
  s.values.floor=85;
  assert.equal(read(s).checks.levels.observedAt,at+47);
});

test('all 12,500 directional limit combinations keep the other direction independent and physical controls on hold', () => {
  const fields = {
    charge:['availableCharge','chargeLimit','portInput','meterInput','inverterInput'],
    discharge:['availableDischarge','dischargeLimit','portOutput','meterOutput','inverterOutput'],
  };
  const counts = { verified:0, unknown:0, failed:0 };
  for (const model of ['ES21','ES22']) for (const side of Object.keys(fields)) {
    for (let n=0; n<5**5; n++) {
      const s = sample();
      s.model = model;
      const variants = fields[side].map((key,i) => {
        const v=Math.floor(n/5**i)%5;
        if (v===1) s.values[key]=0;
        if (v===2) delete s.values[key];
        if (v===3) s.values[key]=i===0 ? 65535 : 4294967295;
        if (v===4) { s.values[key]=0; s.receipts[key]=at-1; }
        return v;
      });
      const r = linkedComparison(s,model+'SYNTHETIC001',{},undefined,null,last).readiness;
      const expected=variants.includes(1)?'failed':variants.some(Boolean)?'unknown':'verified';
      assert.equal(r.checks[side].status,expected);
      assert.equal(r.checks[side==='charge'?'discharge':'charge'].status,'verified');
      for (const key of ['members','target','tasks','backup','load','measurement','recovery']) {
        assert.equal(r.checks[key].status,'unknown');
      }
      assert.equal(r.decision,'hold');
      counts[expected]++;
    }
  }
  assert.deepEqual(counts,{verified:4,unknown:4092,failed:8404});
});

test('separate external allowance from capability, all eight bounds, reserve and future firmware',()=>{
  const s=sample();
  const {authority}=read(s);
  assert.equal(authority.profile,'observed');
  assert.equal(authority.storedBackup,100);
  assert.equal(authority.effectiveBackup,null);
  assert.equal(authority.discharge.lowestReported,500);
  assert.equal(authority.charge.capacity,700);
  s.values.firmware=s.version='1.1.7.35';
  assert.equal(read(s).authority.profile,'unqualified');
  for (const side of ['charge','discharge']){
    const suffix=side==='charge'?'Input':'Output';
    const keys=[side+'Limit','port'+suffix,'meter'+suffix,'inverter'+suffix];
    for(const key of keys)s.values[key]=0;
    const d=read(s).authority[side];
    assert.equal(d.capacity,700);assert.equal(d.permittedWatts,null);
    assert.equal(d.lowestReported,0);assert.deepEqual(d.zero,keys);
    s.receipts[keys[0]]=at-1;
    const missing=read(s).authority[side];
    assert.equal(missing.lowestReported,null);
    assert.deepEqual(missing.zero,keys.slice(1));assert.deepEqual(missing.missing,[keys[0]]);
  }
  assert.equal(read(s).decision,'hold');assert.equal(read(s).authority.decision,'hold');
});
