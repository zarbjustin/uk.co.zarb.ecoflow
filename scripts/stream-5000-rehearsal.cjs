'use strict';
// Synthetic replay only. No device, Homey instance, IO callback or live claim.
const { comparePower, receiptDiagnostics } = require('../.homeybuild/lib/stream5000PairDiagnostics');
const { authorityView } = require('../.homeybuild/lib/stream5000Authority');
const { ownershipStudy } = require('./stream-5000-participant-study.cjs');
const { timingPlan } = require('./stream-5000-stop-jitter.cjs');
const { stopBudget } = require('./stream-5000-control-pilot.cjs');

const positive = x => Number.isSafeInteger(x) && x > 0;
const word = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max ? n : null;

// One analyser per synthetic stream. Do not count a repeated local receipt
// against successive cloud updates (or vice versa). No raw values in output.
function reconcile(samples) {
  let localAt = 0, cloudAt = 0, clock = 0;
  const totals = { invalid:0, scope:0, timing:0, stale:0, replay:0,
    agree:0, oneIdle:0, lowOpposite:0, opposite:0 };
  for (const sample of samples) {
    const { local, cloud, now } = sample ?? {};
    if (!positive(now) || now <= clock) { totals.replay++; continue; }
    if (sample.localScope !== 'system' || sample.cloudScope !== 'system'
      || sample.sameGroup !== true || sample.direct !== true) { totals.scope++; continue; }
    clock = now;
    const pair = comparePower(local, cloud, now);
    if (!pair) {
      const d = receiptDiagnostics(local, cloud, now);
      if (d.result === 'timing') totals.timing++;
      else if ([d.cloudStatus,d.localStatus].includes('expired')) totals.stale++;
      else totals.invalid++;
      continue;
    }
    const repeated = pair.localAt <= localAt || pair.cloudAt <= cloudAt;
    localAt = Math.max(localAt,pair.localAt);
    cloudAt = Math.max(cloudAt,pair.cloudAt);
    if (repeated) totals.replay++;
    else if (pair.agree) totals.agree++;
    else if (!pair.opposite) totals.oneIdle++;
    // Descriptive bin only. No adjustment to the 5 W band, alerts or Energy.
    else if (Math.max(Math.abs(pair.localW),Math.abs(pair.cloudW)) <= 31) totals.lowOpposite++;
    else totals.opposite++;
  }
  return totals;
}

function qualify(s) {
  // Already decoded observations in W and %. No coercion or inferred scaling.
  const report = authorityView(s.family,s.firmware,{
    watts:k=>word(s.watts?.[k],100000),
    capability:k=>word(s.capacity?.[k],65534),
    level:k=>word(s.level?.[k],100),
  });
  if (report.profile !== 'observed') return 'firmware';
  if (report.storedBackup === null || report.storedBackup !== word(s.effectiveReserve,100)) return 'reserve';
  for (const side of [report.charge,report.discharge]) {
    if (!positive(side.capacity) || !positive(side.lowestReported)) return 'limits';
  }
  return 'observed';
}

function screen(before,after,now) {
  const owner = ownershipStudy(before,after);
  if (owner.reason !== 'rehearsal') return owner.reason;
  if (!positive(now) || now < after.at || now-before.at >= 5000) return 'age';
  if (before.firmware !== after.firmware) return 'firmware';
  if (before.effectiveReserve !== after.effectiveReserve) return 'reserve';
  for (const s of [before,after]) {
    if (s.route !== s.main || s.members.some(m=>m.participates && m.family!==s.family)) return 'routing';
    if (s.members.find(m=>m.role==='main').family !== s.family) return 'routing';
    if (s.members.some(m=>m.participates && m.firmware!==s.firmware)) return 'firmware';
    if (s.mode !== 'custom' || s.manualOverride !== false || s.controller !== 'none') return 'controller';
    const q = qualify(s);
    if (q !== 'observed') return q;
  }
  for (const k of ['chargeLimit','dischargeLimit','portInput','portOutput','meterInput','meterOutput','inverterInput','inverterOutput']) {
    if (before.watts[k]!==after.watts[k]) return 'changed-limit';
  }
  for (const k of ['availableCharge','availableDischarge']) {
    if (before.capacity[k]!==after.capacity[k]) return 'changed-limit';
  }
  return 'rehearsal';
}

// A trace is evaluated from scratch. A failed stop, ambiguous handback or
// restart cannot be remedied by a late ACK. No retry or automatic resume.
function rehearse(input) {
  const {before,after,now,events,timing} = input ?? {};
  const result = reason => ({reason, physicalControls:false, resume:false, decision:'hold'});
  const check = screen(before,after,now);
  if (check !== 'rehearsal') return result(check);
  if (!Array.isArray(events) || events.length !== 4) return result('review');
  const stages = ['stop','ack','native','meter'];
  let prior = now;
  for (let i=0; i<stages.length; i++) {
    const e=events[i];
    if (e?.kind !== stages[i] || !positive(e.at) || e.at<=prior
      || e.session!==after.session || e.revision!==after.revision
      || e.firmware!==after.firmware || e.main!==after.main || e.system!==after.system || e.ticket!==events[0].ticket
      || !positive(e.ticket)) return result('review');
    prior=e.at;
    if (i===0) {
      if (e.at-before.at>=5000 || timing?.marginMs!==300) return result('timing');
      const plan=timingPlan(timing);
      if (plan.status!=='timely' || events[1]?.at-e.at!==plan.elapsedMs) return result('timing');
    }
    if (e.at-events[0].at>=stopBudget) return result('late');
    if (e.exclusive!==true || e.route!==after.main || e.tasksRevision!==after.tasksRevision
      || e.manualOverride!==false || e.controller!=='none') return result('intervention');
    if (i===1 && e.accepted!==true) return result('ack');
    if (i===2 && (e.point!==0 || e.target!==0 || e.native!==true || e.pending!==false)) return result('retained');
    if (i===3 && (e.independent!==true || e.recovered!==true)) return result('meter');
  }
  return result('simulated-recovery');
}
module.exports={reconcile,rehearse};
