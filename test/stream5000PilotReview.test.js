'use strict';
const {test}=require('node:test'),a=require('node:assert/strict');
const {review}=require('../scripts/stream-5000-pilot-review.cjs');
const now=500000000,scope='c'.repeat(64);
const c={version:'2.11.0',archive:'a'.repeat(64),source:'b'.repeat(64)};
const old=review(c,null,now);
const ok={archive:c.archive,source:c.source,scope,kind:'hardware',at:now,result:'passed'};
const r={...c,scope,origin:'devkit_install',running:true,installedAt:1,installAcknowledged:true,
  checks:Object.fromEntries(old.open.map(k=>[k,{...ok}]))};
Object.assign(r.checks.soak,{fullCoverage:true,quality:{integrityOK:true},terminalPreserved:true,firstSlot:0,lastSlot:2880,
  start:now-172800000,slots:2881,missed:0,drift:0,missingCounters:0,counterDrops:0,availabilityReviewed:true});
test('readiness stays on hold even for complete example receipts',()=>{
  for(const receipt of [r,null,undefined,{}]){
    const o=review(c,receipt,now);
    a.equal(o.decision,'hold');a.equal(o.physicalControls,false);
    a.doesNotMatch(JSON.stringify(o),/aaaaaaa|bbbbbbb|ccccccc/);
  }
  a.equal(review(c,r,now).open.length,0);
  a.equal(old.open.length,17);
});
test('cannot transfer a previous deployment, release channel, scope or simulation',()=>{
  for(const patch of [{version:'2.8.1'},{version:'2.9.0'},{version:'2.9.1'},{version:'2.10.0'},{version:'2.11.0-rc1'},{origin:'store'},{running:false},
    {source:c.archive},{archive:c.source},{installedAt:now+1},{scope:null},{installAcknowledged:undefined}]){
    a.equal(review(c,{...r,...patch},now).open.length,17);
  }
  for(const key of old.open)for(const patch of [{kind:'replay'},{scope:'d'.repeat(64)},{at:now+1},{at:0},{result:'skipped'},{result:'failed'}]){
    a.deepEqual(review(c,{...r,checks:{...r.checks,[key]:{...r.checks[key],...patch}}},now).open,[key]);
  }
  a.equal(review(c,r,now+15000).rows.exclusiveOwner,'expired');
});
test('full count alone never proves the soak',()=>{
  for(const patch of [{slots:2880},{missed:1},{drift:1},{counterDrops:1},{missingCounters:undefined},{start:now-172799999},
    {availabilityReviewed:false}]){
    const checks={...r.checks,soak:{...r.checks.soak,...patch}};
    a.equal(review(c,{...r,checks},now).rows.soak,'incomplete');
  }
});
test('affirmative integrity, preservation and both scheduled endpoints are mandatory',()=>{
  for(const value of [false,null,undefined,1,'true',{}]){
    for(const patch of [{fullCoverage:value},{quality:{integrityOK:value}},{quality:value},
      {terminalPreserved:value},{firstSlot:value},{lastSlot:value},{start:now-172800001}]){
      const checks={...r.checks,soak:{...r.checks.soak,...patch}};
      const result=review(c,{...r,checks},now);
      a.deepEqual(result.open,['soak']);
      a.equal(result.decision,'hold');
    }
  }
});
