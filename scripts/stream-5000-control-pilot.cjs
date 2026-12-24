'use strict';

// Engineering harness only. Excluded by .homeyignore. No sockets, user input,
// discovery or live credentials. A frame is a proposed operation for a fake peer.
// Do not infer the physical signs, timeout or release semantics from this model.
const { powerPlan, recheckBatteryPlan, snapshotLifetime } = require('../.homeybuild/lib/stream5000PowerPlan');
const addresses = Object.freeze({ heartbeat: 40608, point: 45649, target: 45650 });
function writeFrame(transaction, key, value) {
  if (!Number.isInteger(transaction) || transaction < 1 || transaction > 65535
    || !Number.isInteger(value) || typeof key !== 'string' || !Object.hasOwn(addresses, key)
    || (key === 'heartbeat' && value !== 1)
    || (key === 'point' && ![0, 1].includes(value))
    || (key === 'target' && (!value || Math.abs(value) > 500))) throw Error('invalid-frame');
  const frame = Buffer.alloc(12);
  frame.writeUInt16BE(transaction);
  frame.writeUInt16BE(6, 4);
  frame[6] = 1;
  frame[7] = 6;
  frame.writeUInt16BE(addresses[key], 8);
  frame.writeInt16BE(value, 10);
  return frame;
}

const recovery = require('./stream-5000-recovery-proof.cjs');
const { StudyJournal, binding } = require('./stream-5000-study-journal.cjs');
const london = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function supervised(s) {
  return s && s.permission === 'simulated-control' && s.attended === true && s.exclusive === true
    && s.nativeStop === true && s.directionVerified === true && s.releaseVerified === true
    && s.role === 'main' && s.qualified === s.model + '/' + s.version;
}
function conflict(s) {
  return s.tasksClear !== true || s.reserveIdle !== true || s.coordinatorIdle !== true;
}
function freshPower(s, now) {
  return Number.isSafeInteger(s.measuredAt) && s.measuredAt >= s.at && s.measuredAt <= now
    && Number.isSafeInteger(s.batteryAt) && s.batteryAt >= s.at && s.batteryAt <= s.last
    && Math.abs(s.batteryAt - s.measuredAt) < 5000
    && [s.independentWatts, s.values?.battery].every(w => Number.isFinite(w) && Math.abs(w) <= 100000);
}

// Study thresholds only. No hardware resolution, ramp or direction is inferred.
// The new band must exclude the previous reading and the previous request.
// Simulation budgets, not guarantees of physical response time.
const stopBudget = 2000;
const restoreBudget = 10000;

// Simulation policy only. Require the full interval, including the
// handback observation budget, to fit in the same London evening.
// Study plans are at most 30 minutes. Check the end separately from the
// start so a charge cannot continue renewing across midnight.
function fitsEvening(now, end) {
  return Number.isSafeInteger(now) && now >= 0 && now < end
    && end <= 8640000000000000 - restoreBudget
    && london.format(now) > '23:00:00' && london.format(end + restoreBudget) > '23:00:00';
}
const tolerance = watts => Math.abs(watts) * 0.1;
function baselineMatches(s) {
  return Math.abs(s.values.battery - s.independentWatts) <= Math.max(1, tolerance(s.values.battery))
    && s.values.battery * s.independentWatts >= 0;
}
function distinguishable(target, baseline) {
  return Math.abs(target) >= 20 && Math.abs(target - baseline) > tolerance(target) + 1;
}
function evidence(target, baseline, measured) {
  const within = Math.abs(measured - target) <= tolerance(target);
  const moved = Math.sign(target - baseline) * (measured - baseline) > 1;
  return { within, moved };
}

class Pilot {
  #journal;
  #independent;
  #clock;
  #run;
  #pending;
  #dispatching = false;
  #tx = 0;
  #last = 0;
  #state = 'idle';
  #reason;
  #evidence = {};
  #events = [];

  // Both clocks are simulated. A separate injected elapsed clock models suspension.
  constructor(journal, elapsed = now => now, independentRecovery = false) {
    if (typeof independentRecovery !== 'boolean') throw Error('independent-recovery');
    this.#independent = independentRecovery;
    if (!(journal instanceof StudyJournal) || typeof elapsed !== 'function') throw Error('journal');
    this.#journal = journal;
    this.#clock = elapsed;
  }

  get status() {
    return {
      state: this.#state, reason: this.#reason, deadline: this.#run?.end, evidence: { ...this.#evidence },
      action: this.#state === 'review' && this.#run ? 'operator-stop-required' : undefined,
    };
  }
  get timeline() { return this.#events.map(event => ({ ...event })); }
  #event(event) {
    if (this.#events.length === 32) this.#events.shift();
    this.#events.push({ event, elapsedMs: this.#last - this.#run.start });
  }
  #review(reason) {
    this.#pending = undefined;
    if (this.#run) {
      try { this.#journal.advance(this.#run.key, 'review', this.#run.target); } catch { /* Earlier intent remains. */ }
      this.#event('operator-stop-required');
    }
    this.#state = 'review';
    this.#reason = reason;
    return this.status;
  }
  #record(phase) {
    try {
      this.#journal.advance(this.#run.key, phase, this.#run.target);
      this.#event(phase);
      return true;
    } catch { return false; }
  }
  #advance(now) {
    const mono = this.#clock(now);
    if (!Number.isSafeInteger(now) || now < this.#last || !Number.isSafeInteger(mono)
      || mono - this.#run.origin !== now - this.#run.start) return false;
    this.#last = now;
    return true;
  }
  #issue(key, value, next, now) {
    const frame = writeFrame(++this.#tx, key, value);
    const intent = next === 'verifying-release' ? 'stop' : key;
    if (!this.#record('intent-' + intent)) return this.#review('journal');
    // The fake channel returns this opaque receipt alongside the echo. Matching
    // bytes alone cannot identify a session after transaction IDs restart.
    const ticket = Symbol('channel');
    const timeout = intent === 'stop' ? Math.min(this.#run.end, this.#run.stopAt + stopBudget) : now + 2000;
    this.#pending = { frame, next, ticket, timeout, state: this.#state, key: Object.freeze({ ...this.#run.key }) };
    return { ...this.status, frame: Buffer.from(frame), ticket };
  }

  start(s, input, now, price) {
    if (this.#state !== 'idle') return { state: 'refused', reason: 'already-used' };
    const scope = binding(s);
    if (!supervised(s) || !scope || conflict(s) || s.target !== 0 || s.targetAfter !== 0
      || !Number.isSafeInteger(s.authorisedUntil) || s.authorisedUntil <= now) return this.#review('ownership');
    let plan;
    try { plan = powerPlan(input, s, now, price); } catch { return this.#review('preflight'); }
    const end = now + plan.minutes * 60000;
    const origin = this.#clock(now);
    if (!Number.isSafeInteger(origin) || origin < 0 || !Number.isSafeInteger(end)
      || end > s.authorisedUntil || end > 8640000000000000) return this.#review('duration');
    const target = plan.mode === 'discharge' ? -plan.watts : plan.watts;
    if (target > 0 && !fitsEvening(now, end)) return this.#review('outside-window');
    if (!freshPower(s, now) || !baselineMatches(s) || !distinguishable(target, s.independentWatts)
      || !distinguishable(target, s.values.battery)) return this.#review('baseline');
    const proof = this.#independent && recovery.baseline(s);
    if (this.#independent && !proof) return this.#review('missing-independent-baseline');
    let key;
    try { key = this.#journal.claim(scope, end, target); } catch { return this.#review('journal'); }
    this.#run = { plan, key, proof, start: now, origin, end, target, at: s.last,
      validUntil: plan.expires, baseline: s.independentWatts, measured: s.measuredAt, ack: now };
    this.#last = now;
    this.#state = 'staging';
    this.#evidence = { requested: target, acknowledged: false };
    return this.#issue('target', target, 'staged', now);
  }

  queued(ticket) {
    return !!this.#pending && !this.#pending.sent && this.#pending.ticket === ticket;
  }

  // A queued frame can still be cancelled. Once handed to the simulated
  // channel, delivery may take effect even if the caller cancels immediately.
  take(operation, now, observation) {
    const op = this.#pending;
    if (!op || op.sent || this.#dispatching) return;
    this.#dispatching = true;
    try { return this.#take(op, operation, now, observation); }
    finally { this.#dispatching = false; }
  }

  // A journal fences local claimants only. The fake peer provides a separate
  // instantaneous view at handoff. A real network cannot guarantee atomicity.
  #handoffDecision(s, now, stopping) {
    const r = this.#run;
    const active = ['observed','reducing','releasing'].includes(this.#state);
    const point = active ? 1 : 0;
    if (!supervised(s) || binding(s)?.pin !== r.key.pin || s.at !== now || s.last !== now
      || s.target !== (r.confirmedTarget ?? 0) || s.targetAfter !== s.target
      || s.values?.point !== point || s.values.pointAfter !== point) return 'review';
    // A verified stop needs ownership, not a renewed grant to move power.
    if (stopping) return 'allow';
    const decline = active ? 'stop' : 'review';
    if (conflict(s) || !Number.isSafeInteger(s.authorisedUntil) || s.authorisedUntil < r.end
      || !freshPower(s, now) || !baselineMatches(s)) return decline;
    try {
      const checked = (active ? recheckBatteryPlan : powerPlan)(r.plan, s, now);
      if (checked.watts !== r.plan.watts) return decline;
    } catch { return decline; }
    const samples = [s.values.battery, s.independentWatts];
    if (active && samples.some(w => Math.abs(w - r.confirmedTarget) > tolerance(r.confirmedTarget))) return 'stop';
    if (this.#state !== 'observed') {
      if (samples.some(w => !distinguishable(r.target, w))) return decline;
      // Credit movement only against the last pre-dispatch measurement.
      [r.localBaseline, r.baseline] = samples;
    }
    r.measured = s.measuredAt;
    return 'allow';
  }

  #take(op, operation, now, observation) {
    if (operation?.ticket !== op.ticket) return;
    const validClock = this.#advance(now);
    if (this.#pending !== op || this.#state !== op.state) return;
    if (validClock && this.#canCancel() && (now >= op.timeout || now >= this.#run.end - stopBudget)) {
      this.tick(now, true);
      return;
    }
    if (!validClock || now >= op.timeout
      || now >= this.#run.validUntil || now > this.#run.end || !Buffer.isBuffer(operation.frame)
      || !operation.frame.equals(op.frame) || (op.next !== 'verifying-release'
        && (now >= this.#run.end - stopBudget || (this.#run.target > 0 && !fitsEvening(now, this.#run.end))))) {
      this.#review('dispatch-cancelled');
      return;
    }
    let decision = 'review';
    try { decision = this.#handoffDecision(observation, now, op.next === 'verifying-release'); }
    catch { /* Missing or invalid evidence cannot authorise a simulated handoff. */ }
    if (decision === 'stop' && this.#canCancel()) {
      this.tick(now, true);
      return;
    }
    if (decision !== 'allow') {
      this.#review('handoff-conflict');
      return;
    }
    try {
      if (op !== this.#pending || op.sent || op.state !== this.#state) return;
      return this.#journal.handoff(op.key, () => {
        if (op !== this.#pending || op.sent || op.state !== this.#state) return;
        op.sent = true;
        return { frame: Buffer.from(op.frame), ticket: op.ticket };
      });
    } catch {
      this.#review('journal');
      return undefined;
    }
  }

  // Read-only assessment. Even matching operator evidence cannot prove
  // that an in-flight command will never arrive, or release a claim.
  auditRecovery(rows, now) {
    const run = this.#run;
    if (this.#state !== 'review' || !run?.proof || run.stopAt === undefined) return 'unavailable';
    return recovery.audit(run.proof, this.#last, now, rows) ? 'consistent-review-required' : 'unconfirmed';
  }

  channelLost() {
    if (!this.#run || ['review', 'released'].includes(this.#state)) return this.status;
    return this.#review('lost-channel');
  }

  acknowledge(frame, now, ticket) {
    if (this.#state === 'released' || this.#state === 'review') return this.status;
    const op = this.#pending;
    if (!op?.sent || op.ticket !== ticket || !this.#advance(now) || now >= op.timeout || now >= this.#run.validUntil
      || !Buffer.isBuffer(frame) || !frame.equals(op.frame)) return this.#review('uncertain-write');
    if (now >= this.#run.end && op.next !== 'verifying-release') return this.#review('expired-write');
    if (!this.#record(op.next)) return this.#review('journal');
    this.#run.ack = now;
    if (op.frame.readUInt16BE(8) === addresses.target) {
      this.#evidence.acknowledged = true;
      this.#run.confirmedTarget = this.#run.target;
    }
    this.#pending = undefined;
    this.#state = op.next;
    return this.status;
  }

  // Timer and manual stop are barriers. A fresh owner observation is still
  // required before a release. No retry or speculative release of a staged target.
  #canCancel() {
    return !!this.#pending && !this.#pending.sent && ['observed','reducing'].includes(this.#state);
  }

  stop(now) { return this.tick(now, true); }
  tick(now, manual = false) {
    if (['idle','review','released'].includes(this.#state)) return this.status;
    const r = this.#run;
    if (!this.#advance(now) || !this.#journal.current(r.key) || now >= r.validUntil) return this.#review('operator-stop-required');
    const timedOut = this.#pending && now >= this.#pending.timeout;
    if (timedOut && !this.#canCancel()) return this.#review('operator-stop-required');
    if (this.#state === 'verifying-release' && now - r.ack >= restoreBudget) return this.#review('restore-timeout');
    if (['releasing','verifying-release'].includes(this.#state)) return this.status;
    const responseMissed = this.#state === 'awaiting-power' && now - r.selected >= 10000;
    if (manual || timedOut || now >= r.end - stopBudget || responseMissed || r.stopAt !== undefined) {
      // Only a renewal or reduction still in our own queue can be revoked.
      // A dispatched ticket may have taken effect even without an echo.
      if (this.#canCancel()) {
        this.#pending = undefined;
        r.target = r.confirmedTarget;
        r.plan.watts = Math.abs(r.target);
        this.#evidence = { requested: r.target, acknowledged: true };
        this.#event('queue-cancelled');
      }
      if (this.#pending || ['staged','primed'].includes(this.#state)) return this.#review('staged-or-uncertain');
      if (now >= r.end || (r.stopAt !== undefined && now - r.stopAt >= stopBudget)) return this.#review('operator-stop-required');
      if (r.stopAt === undefined) {
        r.stopAt = now;
        if (!this.#record('stop-due')) return this.#review('journal');
        this.#state = 'stop-due';
      }
    }
    return this.status;
  }

  step(s, now, stop = false, reduceTo) {
    if (['idle','review','released'].includes(this.#state)) return this.status;
    const r = this.#run;
    const prior = this.#last;
    if (!this.#advance(now) || !this.#journal.current(r.key) || !supervised(s) || binding(s)?.pin !== r.key.pin
      || !Number.isSafeInteger(s.at) || !Number.isSafeInteger(s.last) || s.at <= r.at
      || s.at < prior || s.at <= r.ack || s.last < s.at || s.last > now || now - s.at >= snapshotLifetime
      || s.last - s.at > 5000 || !s.values || s.targetAfter !== s.target) return this.#review('scope-or-receipt');
    if (now >= r.validUntil) return this.#review('missed-observation');
    if (this.#pending && (this.#canCancel() || stop || now >= r.end - stopBudget)) {
      const result = this.tick(now, true);
      if (result.state !== 'stop-due') return result;
    }
    if (this.#pending) return this.#review('missing-ack');
    r.at = s.last;
    r.validUntil = s.at + snapshotLifetime;
    const fresh = freshPower(s, now) && s.measuredAt > r.measured && s.measuredAt > r.ack;
    if (fresh) r.measured = s.measuredAt;
    const v = s.values;
    if (this.#state === 'verifying-release') {
      // A known owner can send Stop despite a newly active task. Do not clear
      // the journal while another writer could account for the apparent recovery.
      if (conflict(s)) return this.#review('recovery-conflict');
      if (now - r.ack >= restoreBudget || v.faults !== 0 || v.connection !== 'onGrid'
        || v.point !== 0 || v.pointAfter !== 0 || s.target !== 0 || !Number.isSafeInteger(s.restoredAt)
        || s.restoredAt < s.at || s.restoredAt > now || s.nativeRestored !== true || s.physicalStop !== true
        || s.restoredAt <= r.ack || !fresh || s.restoredAt > s.measuredAt
        || s.restoredAt > s.batteryAt) return this.#review('restore-unconfirmed');
      if (s.independentWatts !== 0 || v.battery !== 0) return this.#review('native-power-unverified');
      if (r.proof) {
        const observed = recovery.observe(r.proof, r.witness, s);
        if (!observed) return this.#review('independent-recovery-unconfirmed');
        r.witness = observed;
        if (!observed.complete) return this.status;
      }
      if (!this.#record('released')) return this.#review('journal');
      if (r.proof) this.#evidence.independentRecovery = true;
      this.#evidence.restored = true;
      this.#state = 'released';
      return this.status;
    }
    const before = this.#state === 'staged' || this.#state === 'primed';
    if (s.target !== r.target || v.point !== (before ? 0 : 1) || v.pointAfter !== v.point) {
      return this.#review('unexpected-controller');
    }
    if (now >= r.end || (r.stopAt !== undefined && now - r.stopAt >= stopBudget)) return this.#review('operator-stop-required');
    let release = stop || r.stopAt !== undefined || now >= r.end - 2000 || conflict(s)
      || (this.#state === 'awaiting-power' && now - r.selected >= 10000)
      || !Number.isSafeInteger(s.authorisedUntil) || s.authorisedUntil < r.end;
    if (!release) {
      try {
        const checked = (before ? powerPlan : recheckBatteryPlan)(r.plan, s, now);
        release = checked.watts !== r.plan.watts;
      } catch { release = true; }
    }
    if (release) return before ? this.#review('staged-target') : this.#release(now);
    if (before && (!fresh || !baselineMatches(s) || !distinguishable(r.target, v.battery)
      || !distinguishable(r.target, s.independentWatts)
      || (r.target > 0 && !fitsEvening(now, r.end)))) return this.#review('staged-target');
    if (reduceTo !== undefined && (this.#state !== 'observed' || !Number.isInteger(reduceTo)
      || reduceTo < 1 || reduceTo >= Math.abs(r.target))) return before ? this.#review('staged-target') : this.#release(now);
    if (this.#state === 'staged') {
      r.beat = now;
      return this.#issue('heartbeat', 1, 'primed', now);
    }
    if (now - r.beat >= 60000) return this.#review('heartbeat-expired');
    if (this.#state === 'primed') {
      r.baseline = s.independentWatts;
      r.localBaseline = v.battery;
      r.selected = now;
      return this.#issue('point', 1, 'awaiting-power', now);
    }
    if (!fresh) return this.#release(now);
    const measured = s.independentWatts;
    const check = evidence(r.target, r.baseline, measured);
    const local = evidence(r.target, r.localBaseline, v.battery);
    check.within = check.within && local.within;
    check.moved = check.moved && local.moved;
    Object.assign(this.#evidence, check);
    if (!check.within || !check.moved) {
      if (this.#state === 'awaiting-power' && measured === 0 && v.battery === 0 && now - r.selected < 10000) return this.status;
      return this.#release(now);
    }
    if (reduceTo !== undefined) {
      const next = Math.sign(r.target) * reduceTo;
      if (!distinguishable(next, measured)
        || Math.abs(next - r.target) <= tolerance(next) + tolerance(r.target)) return this.#release(now);
      r.baseline = measured;
      r.localBaseline = v.battery;
      r.target = next;
      r.plan.watts = reduceTo;
      r.selected = now;
      this.#evidence = { requested: next, acknowledged: false };
      this.#state = 'reducing';
      return this.#issue('target', r.target, 'awaiting-power', now);
    }
    if (this.#state !== 'observed' && !this.#record('observed')) return this.#review('journal');
    this.#state = 'observed';
    if (now - r.beat >= 20000) {
      r.beat = now;
      return this.#issue('heartbeat', 1, 'observed', now);
    }
    return this.status;
  }

  #release(now) {
    this.#run.stopAt ??= now;
    this.#state = 'releasing';
    return this.#issue('point', 0, 'verifying-release', now);
  }
}
module.exports = { Pilot, writeFrame, StudyJournal, stopBudget };
