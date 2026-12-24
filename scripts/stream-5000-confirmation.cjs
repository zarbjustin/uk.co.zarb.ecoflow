'use strict';

// Offline only. Separate the prerequisites for movement from the time it
// takes to reconfirm an existing, simulated owner's identity for Stop.
const { Study, epoch } = require('./stream-5000-fake-peer.cjs');
const { binding } = require('./stream-5000-study-journal.cjs');
const { exercise } = require('./check-stream-5000-modbus-package.cjs');
const { powerPlan, limitDetail } = require('../.homeybuild/lib/stream5000PowerPlan');

function blockers(plan, original, latest, now) {
  if (!plan || !Number.isInteger(plan.minutes) || plan.minutes < 1 || plan.minutes > 30) return ['plan'];
  const first = binding(original);
  if (!first || first.pin !== binding(latest)?.pin) return ['scope'];
  const issues = new Set();
  if (!Number.isSafeInteger(now) || latest.last !== now || latest.at <= original.last
    || latest.measuredAt <= original.measuredAt) issues.add('timing');
  for (const s of [original, latest]) {
    if (s.role !== 'main' || s.qualified !== s.model+'/'+s.version || s.membersVerified !== true
      || !Array.isArray(s.memberModels) || s.memberModels.length !== s.members.length
      || !s.members.every((id,i) => s.memberModels[i] === s.model)) issues.add('participants');
    if (s.exclusive !== true || s.permission !== 'simulated-control' || s.coordinatorIdle !== true
      || s.reserveIdle !== true) issues.add('ownership');
    if (s.nativeStop !== true || s.releaseVerified !== true || s.attended !== true) issues.add('stop');
    if (!Number.isSafeInteger(s.authorisedUntil) || s.authorisedUntil < now + plan.minutes*60000) issues.add('authority');
    if (s.tasksClear !== true) issues.add('tasks');
    if (s.backupEnabled !== original.backupEnabled || s.backupVerified !== true || typeof s.backupEnabled !== 'boolean'
      || (s.backupEnabled === false && s.values?.reserve !== 0)) issues.add('backup');
    if (s.target !== 0 || s.targetAfter !== 0) issues.add('retained');
    if (s.directionVerified !== true || !Number.isSafeInteger(s.batteryAt) || s.batteryAt < s.at || s.batteryAt > s.last
      || !Number.isSafeInteger(s.measuredAt) || s.measuredAt < s.at || Math.abs(s.measuredAt-s.batteryAt) >= 5000
      || s.measuredAt > s.last || !Number.isFinite(s.independentWatts)
      || s.independentWatts !== s.values?.battery) issues.add('measurement');
    try {
      const p = powerPlan(plan, s, now);
      if (p.watts !== plan.watts) issues.add('capped');
    } catch (e) {
      const detail = limitDetail(e);
      issues.add(detail ? detail.bound+'.'+detail.reason : e.message === 'occupied' ? 'selector' : 'plan');
    }
  }
  // Empty means no discrepancy in this fixture. Never return an approval,
  // operation, transaction or endpoint. The pilot does not consume this result.
  return [...issues];
}

async function profile() {
  // Count the real reader requests against the package check's fake socket.
  // A full observation also needs two retained-target observations via the
  // separate target reader. Both strategies keep the member brackets.
  const counts = await exercise(require('../.homeybuild/lib/stream5000LocalComparison'));
  const rows = [];
  for (const linked of [false,true]) {
    for (const full of [true,false]) {
      const requests = counts.target + (full ? counts.snapshot : 0)
        + (linked ? 2 * counts.member * (full ? 2 : 1) : 0);
      const result = { linked, full, requests, trials:0, missed:0, latestAckMs:null, worstMs:0 };
      for (const perRead of [10,25,50,75,100,150,200]) {
        for (const setup of [0,100,300]) {
          for (const ack of [25,100,300]) {
            const s = new Study();
            try {
              s.select();
              if (s.step(500).state !== 'observed' || s.pilot.stop(epoch+1000).state !== 'stop-due') throw Error('fixture');
              const ready = setup + perRead * requests;
              const total = ready + ack;
              const op = s.step(1000 + ready);
              // FakePeer delivers its reply 1 ms after arrival.
              const reply = op.frame ? s.send(op,1000 + ready)?.(1000 + total - 1) : s.pilot.status;
              const accepted = reply?.state === 'verifying-release';
              if (accepted !== (total < 2000) || !s.journal.size || s.peer.duplicates) throw Error('unexpected-stop-result');
              if (accepted) result.latestAckMs = Math.max(result.latestAckMs ?? 0,total);
              else result.missed++;
              result.worstMs = Math.max(result.worstMs,total);
              result.trials++;
            } finally { s.journal.close(); }
          }
        }
      }
      rows.push(result);
    }
  }
  return rows;
}

module.exports = { blockers, profile };
if (require.main === module) profile().then(rows => console.log(JSON.stringify(rows)));
