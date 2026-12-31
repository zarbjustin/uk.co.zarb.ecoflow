'use strict';

// Offline, fixed-clock analysis. The caller establishes the release and identity.
// Minute samples describe what was visible. A stretch of remote-only samples
// need not describe a single uninterrupted hardware failure.
const minute = 60000;
const slotCount = 2881;
const time = n => Number.isSafeInteger(n) && n > 0;

function fallbackStudy() {
  const result = { episodes:0, samples:0, recovered:0, extended:0, interrupted:0, pending:0, longest:0 };
  let length = 0;
  function breakRun() {
    if (length) result.interrupted++;
    length = 0;
  }
  function observe(local, remote, qualified) {
    if (!qualified || (local !== true && !(local === false && remote === true))) {
      breakRun();
    } else if (local === true) {
      if (length) result.recovered++;
      length = 0;
    } else {
      if (!length) result.episodes++;
      if (++length === 2) result.extended++;
      result.samples++;
      result.longest = Math.max(result.longest, length);
    }
  }
  return {observe, breakRun, report: () => ({...result,pending:Number(length>0)})};
}

// A last-known "running" flag cannot attest to the collector after a reboot.
// Re-evaluate age against an explicit caller-supplied clock even if no new
// observations were appended. No processes are launched, touched or inferred.
function collectionHealth({start, last, lastSlot, observed, now, bootAt, worker, supervisor}) {
  if (![start,last,now].every(time) || now < last || last < start ||
      !Number.isSafeInteger(lastSlot) || lastSlot < 0 || lastSlot >= slotCount ||
      !Number.isSafeInteger(observed) || observed < 1 || observed > lastSlot+1 ||
      Math.floor((last-start)/minute)!==lastSlot || (lastSlot===0 && start!==last) ||
      (bootAt!=null && (!time(bootAt)||bootAt>now))) throw Error('Invalid observation clock');
  const ageMs=now-last;
  const lastDue=Math.min(slotCount-1,Math.floor((now-start)/minute));
  const missedBeforeLast=lastSlot+1-observed;
  // Do not count a slot still open for the collector's 30 s admission window.
  const overdue=Math.max(0,Math.min(slotCount-1,Math.floor((now-start-30000)/minute))-lastSlot);
  let state='unverified';
  if (lastSlot===slotCount-1) state='ended';
  else if (bootAt!=null && bootAt>last) state='reboot_since_sample';
  else if (worker===false || supervisor===false) state='process_missing';
  else if (ageMs>=90000 || overdue) state='stale';
  else if (worker===true && supervisor===true) state='collecting';
  return {state,ageMs,missedBeforeLast,overdue,dueSinceLast:lastDue-lastSlot,
    needsReview:state!=='collecting' && state!=='ended' || missedBeforeLast>0 || overdue>0};
}

module.exports={fallbackStudy,collectionHealth};
