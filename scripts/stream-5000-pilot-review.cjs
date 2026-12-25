'use strict';
// Offline decision support. Only aggregate, independently reviewed receipts
// are inputs. This module cannot open a transport or issue an authorisation.
const keys=['preservation','identity','firmware','members','chargeLimits','dischargeLimits','backup',
  'retainedTarget','exclusiveOwner','nativeTasks','independentMeter','independentStop','stopLatency',
  'nativeRecovery','counterContinuity','soak','powerAgreement','operatorPlan'];
const hash=v=>typeof v==='string'&&/^(?!0{64}$)[a-f0-9]{64}$/.test(v);
const validMs=v=>Number.isSafeInteger(v)&&v>0;
// Require affirmative evidence for these checks. A pass label alone is not a measurement.
// Only redacted aggregate observations are accepted. This cannot grant write authority.
function supported(key,r) {
  switch(key) {
    case 'preservation': return r.identities===true && r.settings===true && r.history===true
      && r.flows===true && r.energyRoles===true;
    case 'identity': return r.pairedVerified===true && r.mainVerified===true;
    case 'firmware': return r.versionVerified===true && r.profileVerified===true;
    case 'independentMeter': return r.sameScope===true && r.independent===true && r.timeAligned===true;
    case 'counterContinuity': return r.decreases===0 && r.missing===0 && r.compared>0 && Number.isSafeInteger(r.compared);
    case 'powerAgreement': {
      // A full monitoring run can still contain unexplained changes of direction.
      const p=r.comparison;
      return p?.directSystem===true && p.independentClockProgress===true && p.chargePairs>0
        && p.dischargePairs>0 && p.idlePairs>0
        && [p.chargePairs,p.dischargePairs,p.idlePairs,p.paired].every(Number.isSafeInteger)
        && p.chargePairs+p.dischargePairs+p.idlePairs===p.paired
        && p.unresolvedDirection===0 && p.unresolvedLargeDifference===0
        && p.recoveryVerified===true && p.counterWindowsVerified===true;
    }
    case 'operatorPlan': return r.durationBounded===true && r.ownerPresent===true && r.handbackReviewed===true;
    case 'chargeLimits':
    case 'dischargeLimits':
      return r.direction===(key==='chargeLimits'?'charge':'discharge') && r.effectiveLimitsVerified===true
        && Array.isArray(r.boundsW) && r.boundsW.length===4
        && [0,1,2,3].every(i=>Object.hasOwn(r.boundsW,i)&&validMs(r.boundsW[i])&&r.boundsW[i]<=100000)
        && validMs(r.permittedW) && r.permittedW<=Math.min(...r.boundsW)
        && r.externalPermissionVerified===true;
    case 'members': return r.mainVerified===true && r.allParticipantsVerified===true && r.scopeStable===true;
    case 'retainedTarget': return r.selector===0 && r.targetW===0 && r.pending===false;
    case 'exclusiveOwner': return r.otherController===false && r.coordinatorIdle===true && r.manualOverride===false;
    case 'nativeTasks': return r.tasksClear===true && r.modeVerified===true;
    case 'backup': return Number.isInteger(r.effectivePct)&&r.effectivePct>=0&&r.effectivePct<=100&&r.effectiveVerified===true;
    case 'independentStop': return r.withoutHomey===true && r.withoutLan===true;
    case 'stopLatency': return r.physicalStopObserved===true && validMs(r.elapsedMs) && r.elapsedMs<2000;
    case 'nativeRecovery': return r.nativeConfirmed===true && r.meterConfirmed===true && r.resumed===false;
    case 'soak': return (r.stopped===undefined || r.stopped===false)
      && (r.quality?.complete===undefined || r.quality.complete===true)
      && ['missingSlots','longestMissing','drift','counterDrops','missingCounters','unknownSources']
      .every(k=>r.quality?.[k]===0) && r.neither===0;
    default: return false;
  }
}
function review(candidate, receipt, now) {
  if(!hash(candidate?.archive)||!hash(candidate?.source)||candidate.archive===candidate.source
    ||candidate.version!==require('../package.json').version||!validMs(now))throw Error('candidate');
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
        status=supported(key,r)?'recorded':'incomplete';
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
  const monitorKeys=['preservation','identity','firmware','members','counterContinuity','soak'];
  const monitoringOpen=monitorKeys.filter(k=>rows[k]!=='recorded');
  return {version:candidate.version, runtimeMatched:pinned, rows, monitoringOpen,
    monitoring:monitoringOpen.length?'hold':'review-required',
    open:keys.filter(k=>rows[k]!=='recorded'), physicalControls:false, decision:'hold'};
}
module.exports={review};
