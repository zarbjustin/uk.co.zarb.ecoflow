'use strict';
const {test}=require('node:test'),a=require('node:assert/strict');
const {review}=require('../scripts/stream-5000-pilot-review.cjs');
const now=500000000,scope='c'.repeat(64);
const c={version:require('../package.json').version,archive:'a'.repeat(64),source:'b'.repeat(64)};
const old=review(c,null,now);
const ok={archive:c.archive,source:c.source,scope,kind:'hardware',at:now,result:'passed'};
const r={...c,scope,origin:'devkit_install',running:true,installedAt:1,installAcknowledged:true,
  checks:Object.fromEntries(old.open.map(k=>[k,{...ok}]))};
for(const side of ['chargeLimits','dischargeLimits']){
  Object.assign(r.checks[side],{direction:side==='chargeLimits'?'charge':'discharge',effectiveLimitsVerified:true,boundsW:[100,200,300,400],permittedW:100,externalPermissionVerified:true});
}
Object.assign(r.checks.preservation,{identities:true,settings:true,history:true,flows:true,energyRoles:true});
Object.assign(r.checks.identity,{pairedVerified:true,mainVerified:true});
Object.assign(r.checks.firmware,{versionVerified:true,profileVerified:true});
Object.assign(r.checks.independentMeter,{sameScope:true,independent:true,timeAligned:true});
Object.assign(r.checks.counterContinuity,{decreases:0,missing:0,compared:5});
Object.assign(r.checks.powerAgreement,{comparison:{directSystem:true,independentClockProgress:true,
 chargePairs:2,dischargePairs:3,idlePairs:2,paired:7,unresolvedDirection:0,unresolvedLargeDifference:0,
 recoveryVerified:true,counterWindowsVerified:true}});
Object.assign(r.checks.operatorPlan,{durationBounded:true,ownerPresent:true,handbackReviewed:true});
Object.assign(r.checks.members,{mainVerified:true,allParticipantsVerified:true,scopeStable:true});
Object.assign(r.checks.retainedTarget,{selector:0,targetW:0,pending:false});
Object.assign(r.checks.exclusiveOwner,{otherController:false,coordinatorIdle:true,manualOverride:false});
Object.assign(r.checks.nativeTasks,{tasksClear:true,modeVerified:true});
Object.assign(r.checks.backup,{effectivePct:20,effectiveVerified:true});
Object.assign(r.checks.independentStop,{withoutHomey:true,withoutLan:true});
Object.assign(r.checks.stopLatency,{physicalStopObserved:true,elapsedMs:1999});
Object.assign(r.checks.nativeRecovery,{nativeConfirmed:true,meterConfirmed:true,resumed:false});
Object.assign(r.checks.soak,{fullCoverage:true,neither:0,quality:{integrityOK:true,missingSlots:0,longestMissing:0,
  drift:0,counterDrops:0,missingCounters:0,unknownSources:0},terminalPreserved:true,firstSlot:0,lastSlot:2880,
  start:now-172800000,slots:2881,missed:0,drift:0,missingCounters:0,counterDrops:0,availabilityReviewed:true});
test('readiness stays on hold even for complete example receipts',()=>{
  for(const receipt of [r,null,undefined,{}]){
    const o=review(c,receipt,now);
    a.equal(o.decision,'hold');a.equal(o.physicalControls,false);
    a.doesNotMatch(JSON.stringify(o),/aaaaaaa|bbbbbbb|ccccccc/);
  }
  a.equal(review(c,r,now).open.length,0);
  a.equal(old.open.length,18);
});
test('cannot transfer a previous deployment, release channel, scope or simulation',()=>{
  for(const patch of [{version:'2.15.0'},{version:'2.14.0'},{version:'2.13.0'},{version:'2.12.0'},{version:'2.8.1'},{version:'2.9.0'},{version:'2.9.1'},{version:'2.10.0'},{version:'2.11.0'},{version:'2.12.0-rc1'},{origin:'store'},{running:false},
    {source:c.archive},{archive:c.source},{installedAt:now+1},{scope:null},{installAcknowledged:undefined}]){
    a.equal(review(c,{...r,...patch},now).open.length,18);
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
test('contradictory receipts and unverified physical evidence cannot be signed off by a passed label',()=>{
  const block=(k,patch)=>{
    const checks={...r.checks,[k]:{...r.checks[k],...patch}};
    const out=review(c,{...r,checks},now);
    a.deepEqual(out.open,[k]);
    a.equal(out.physicalControls,false);
  };
  for(const key of ['chargeLimits','dischargeLimits']){
    for(const boundsW of [null,[100,100,100],[100,0,100,100],[100,,100,100],[100,100,100,99]])block(key,{boundsW});
    block(key,{externalPermissionVerified:false});
    block(key,{permittedW:101});
  }
  for(const [k,p] of [['members',{allParticipantsVerified:false}],['retainedTarget',{targetW:-1}],
    ['exclusiveOwner',{otherController:true}],['nativeTasks',{tasksClear:null}],
    ['backup',{storedPct:100,effectiveVerified:false}],['stopLatency',{physicalStopObserved:false}],
    ['stopLatency',{elapsedMs:2000}],['independentStop',{withoutLan:false}],
    ['nativeRecovery',{meterConfirmed:false}],['nativeRecovery',{resumed:true}],['soak',{neither:1}]])block(k,p);
  for(const key of Object.keys(r.checks.soak.quality)){
    if(key!=='integrityOK')block('soak',{quality:{...r.checks.soak.quality,[key]:1}});
  }
});

test('monitoring can go to review with every physical gate still closed and cannot inherit old evidence',()=>{
 const monitoring=['preservation','identity','firmware','members','counterContinuity','soak'];
 const checks=Object.fromEntries(monitoring.map(k=>[k,r.checks[k]]));
 const out=review(c,{...r,checks},now);
 a.deepEqual(out.monitoringOpen,[]); a.equal(out.monitoring,'review-required');
 a.equal(out.physicalControls,false);a.equal(out.decision,'hold');
 a.ok(out.open.includes('independentStop'));
 for(const key of Object.keys(r.checks)){
   const onlyLabel=review(c,{...r,checks:{...r.checks,[key]:{...ok}}},now);
   a.ok(onlyLabel.open.includes(key),key);
 }
 for(const version of ['2.9.0','2.10.0','2.13.0','2.14.0','2.15.0']){
   a.equal(review(c,{...r,version},now).monitoring,'hold');
 }
 const swapped={...r.checks,chargeLimits:r.checks.dischargeLimits};
 a.deepEqual(review(c,{...r,checks:swapped},now).open,['chargeLimits']);
});

test('the monitoring review cannot clear unexplained disagreements or replace an independent hardware check',()=>{
 const x=r.checks.powerAgreement;
 for(const issue of [{directSystem:false},{independentClockProgress:false},{paired:10},{idlePairs:0},
   {chargePairs:0},{dischargePairs:0},{unresolvedDirection:1},{unresolvedLargeDifference:1},
   {recoveryVerified:false},{counterWindowsVerified:false},{chargePairs:'2'}]){
   const comparison={...x.comparison,...issue};
   const out=review(c,{...r,checks:{...r.checks,powerAgreement:{...x,comparison}}},now);
   a.deepEqual(out.open,['powerAgreement']);
   a.equal(out.monitoring,'review-required');
   a.equal(out.physicalControls,false);
 }
 for(const flag of [true,'false',1,null]){
   const stopped={...r.checks.soak,stopped:flag};
   a.equal(review(c,{...r,checks:{...r.checks,soak:stopped}},now).monitoring,'hold');
 }
 for(const complete of [false,'true',1,null]){
   const quality={...r.checks.soak.quality,complete};
   const invalid={...r.checks.soak,quality};
   a.equal(review(c,{...r,checks:{...r.checks,soak:invalid}},now).monitoring,'hold');
 }
});
