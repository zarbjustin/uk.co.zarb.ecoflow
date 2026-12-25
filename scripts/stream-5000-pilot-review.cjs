'use strict';
// Offline decision support. Only aggregate, independently reviewed receipts
// are inputs. This module cannot open a transport or issue an authorisation.
const keys=['preservation','identity','firmware','members','chargeLimits','dischargeLimits','backup',
  'retainedTarget','exclusiveOwner','nativeTasks','independentMeter','independentStop','stopLatency',
  'nativeRecovery','counterContinuity','soak','operatorPlan'];
const hash=v=>typeof v==='string'&&/^(?!0{64}$)[a-f0-9]{64}$/.test(v);
const validMs=v=>Number.isSafeInteger(v)&&v>0;
function review(candidate, receipt, now) {
  if(!hash(candidate?.archive)||!hash(candidate?.source)||candidate.archive===candidate.source
    ||candidate.version!=='2.11.0'||!validMs(now))throw Error('candidate');
  const pinned=receipt?.version===candidate.version&&receipt.origin==='devkit_install'
    &&receipt.running===true&&receipt.installAcknowledged===true&&receipt.archive===candidate.archive
    &&receipt.source===candidate.source&&hash(receipt.scope)&&validMs(receipt.installedAt)
    &&receipt.installedAt<=now;
  const rows={};
  for(const key of keys){
    const r=receipt?.checks?.[key];
    let status='missing';
    if(!pinned)status='runtime-unverified';
    else if(r){
      const same=r.scope===receipt.scope&&r.archive===candidate.archive&&r.source===candidate.source;
      const observed=same&&r.kind==='hardware'&&validMs(r.at)&&r.at>=receipt.installedAt&&r.at<=now;
      if(!observed)status='mismatch';
      else if(r.result==='failed')status='failed';
      else if(r.result==='passed'){
        status='recorded';
        if(key==='soak'&&(!validMs(r.start)||r.start<receipt.installedAt||r.at-r.start!==172800000
          ||r.fullCoverage!==true||r.quality?.integrityOK!==true||r.terminalPreserved!==true
          ||r.firstSlot!==0||r.lastSlot!==2880
          ||r.slots!==2881||r.missed!==0||r.counterDrops!==0||r.missingCounters!==0
          ||r.drift!==0||r.availabilityReviewed!==true))status='incomplete';
        if(['members','exclusiveOwner','nativeTasks','retainedTarget','backup','chargeLimits','dischargeLimits']
          .includes(key)&&now-r.at>=15000)status='expired';
      }
    }
    rows[key]=status;
  }
  return {version:candidate.version, runtimeMatched:pinned, rows,
    open:keys.filter(k=>rows[k]!=='recorded'), physicalControls:false, decision:'hold'};
}
module.exports={review};
