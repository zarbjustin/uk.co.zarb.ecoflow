'use strict';

// Engineering harness only. Excluded by .homeyignore. No sockets, user input,
// discovery or live credentials. A frame is a proposed operation for a fake peer.
// Do not infer the physical signs, timeout or release semantics from this model.
const { powerPlan, recheckBatteryPlan } = require('../.homeybuild/lib/stream5000PowerPlan');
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

const identity = ['main', 'group', 'version', 'model', 'session', 'owner', 'link'];
function supervised(s) {
  return s && s.permission === 'simulated-control' && s.attended === true && s.exclusive === true
    && s.nativeStop === true && s.directionVerified === true && s.releaseVerified === true
    && s.role === 'main' && s.qualified === s.model + '/' + s.version
    && identity.every(k => typeof s[k] === 'string' && s[k].trim().length > 0);
}

// One controller owns all simulated sessions in a study. An interrupted operation
// quarantines that group, including on reconstruction from the study journal.
// No API for clearing a quarantine or silently resuming a prior command.
class Pilot {
  #journal;
  #run;
  #pending;
  #tx = 0;
  #last = 0;
  #state = 'idle';
  #reason;
  constructor(journal) {
    if (!(journal instanceof Map)) throw Error('journal');
    this.#journal = journal;
  }

  get status() { return { state: this.#state, reason: this.#reason }; }
  #review(reason) {
    this.#pending = undefined;
    this.#state = 'review';
    this.#reason = reason;
    return this.status;
  }

  #issue(key, value, next, now) {
    const frame = writeFrame(++this.#tx, key, value);
    this.#pending = { frame, next, timeout: now + 2000 };
    return { ...this.status, frame: Buffer.from(frame) };
  }

  start(s, input, now, price) {
    if (this.#state !== 'idle') return { state: 'refused', reason: 'already-used' };
    if (!supervised(s) || this.#journal.has(s.group) || s.target !== 0
      || !Number.isSafeInteger(s.authorisedUntil) || s.authorisedUntil <= now) return this.#review('ownership');
    let plan;
    try { plan = powerPlan(input, s, now, price); } catch { return this.#review('preflight'); }
    const end = now + plan.minutes * 60000;
    if (end > s.authorisedUntil) return this.#review('duration');
    const target = plan.mode === 'discharge' ? -plan.watts : plan.watts;
    const token = Symbol('trial');
    this.#journal.set(s.group, token);
    this.#run = { plan, token, end, target, at: s.last, pin: Object.fromEntries(identity.map(k => [k, s[k]])) };
    this.#last = now;
    this.#state = 'staging';
    // A synthetic assumption: stage only while no point is selected. Re-read
    // before activation. Real sequence requires firmware-specific qualification.
    return this.#issue('target', target, 'staged', now);
  }

  acknowledge(frame, now) {
    if (this.#state === 'released' || this.#state === 'review') return this.status;
    const op = this.#pending;
    if (!op || !Number.isSafeInteger(now) || now < this.#last || now >= op.timeout
      || !Buffer.isBuffer(frame) || !frame.equals(op.frame)) return this.#review('uncertain-write');
    if (now >= this.#run.end && op.next !== 'verifying-release') return this.#review('expired-write');
    this.#last = now;
    this.#pending = undefined;
    this.#state = op.next;
    return this.status;
  }

  // Advance using a new, independently read snapshot. A write echo alone never
  // confirms power. No automatic retry, reactivation, increase or ownership transfer.
  step(s, now, stop = false, reduceTo) {
    if (['idle','review','released'].includes(this.#state)) return this.status;
    const r = this.#run;
    if (!Number.isSafeInteger(now) || now < this.#last || !supervised(s)
      || identity.some(k => r.pin[k] !== s[k]) || this.#journal.get(s.group) !== r.token
      || !Number.isSafeInteger(s.at) || !Number.isSafeInteger(s.last) || s.at <= r.at
      || s.at < this.#last || s.last < s.at || s.last > now || now - s.at >= 15000
      || s.last - s.at > 5000 || !s.values) return this.#review('scope-or-receipt');
    if (now - r.at >= 15000) return this.#review('missed-observation');
    if (this.#pending) return this.#review('missing-ack');
    this.#last = now;
    r.at = s.last;
    const v = s.values;
    if (this.#state === 'verifying-release') {
      if (v.point !== 0 || v.pointAfter !== 0 || s.target !== 0 || !Number.isSafeInteger(s.restoredAt) || s.restoredAt < s.at
        || s.restoredAt > now || s.nativeRestored !== true || s.physicalStop !== true) {
        return this.#review('restore-unconfirmed');
      }
      this.#journal.delete(s.group);
      this.#state = 'released';
      return this.status;
    }
    const before = this.#state === 'staged' || this.#state === 'primed';
    if (s.target !== r.target || v.point !== (before ? 0 : 1) || v.pointAfter !== v.point) {
      return this.#review('unexpected-controller');
    }
    // A verified stop takes priority over starting or renewing. A stale or
    // conflicting owner can never send a speculative stop to another controller.
    let release = stop || now >= r.end || !Number.isSafeInteger(s.authorisedUntil) || s.authorisedUntil < r.end;
    if (!release) {
      try {
        const checked = (before ? powerPlan : recheckBatteryPlan)(r.plan, s, now);
        release = checked.watts !== r.plan.watts;
      } catch { release = true; }
    }
    if (release) {
      if (before) return this.#review('staged-target');
      return this.#release(now);
    }
    if (reduceTo !== undefined && (this.#state !== 'observed' || !Number.isInteger(reduceTo)
      || reduceTo < 1 || reduceTo >= Math.abs(r.target))) return before ? this.#review('staged-target') : this.#release(now);
    if (this.#state === 'staged') {
      r.beat = now;
      return this.#issue('heartbeat', 1, 'primed', now);
    }
    if (now - r.beat >= 60000) return this.#review('heartbeat-expired');
    if (this.#state === 'primed') {
      r.selected = now;
      return this.#issue('point', 1, 'awaiting-power', now);
    }
    if (!Number.isSafeInteger(s.measuredAt) || s.measuredAt < s.at || s.measuredAt > now) return this.#release(now);
    const measured = s.independentWatts;
    const matches = Number.isFinite(measured) && Math.sign(measured) === Math.sign(r.target)
      && Math.abs(measured - r.target) <= Math.max(10, Math.abs(r.target) * 0.1);
    if (!matches) {
      if (this.#state === 'awaiting-power' && measured === 0 && now - r.selected < 10000) return this.status;
      return this.#release(now);
    }
    if (reduceTo !== undefined) {
      r.target = Math.sign(r.target) * reduceTo;
      r.plan.watts = reduceTo;
      r.selected = now;
      this.#state = 'reducing';
      return this.#issue('target', r.target, 'awaiting-power', now);
    }
    this.#state = 'observed';
    if (now - r.beat >= 20000) {
      r.beat = now;
      return this.#issue('heartbeat', 1, 'observed', now);
    }
    return this.status;
  }

  #release(now) {
    this.#state = 'releasing';
    return this.#issue('point', 0, 'verifying-release', now);
  }

  tick(now) {
    if (['idle','review','released'].includes(this.#state)) return this.status;
    if (!Number.isSafeInteger(now) || now < this.#last || (this.#pending && now >= this.#pending.timeout)
      || now - this.#run.at >= 15000 || (now >= this.#run.end && !['releasing','verifying-release'].includes(this.#state))) {
      return this.#review('operator-stop-required');
    }
    this.#last = now;
    return this.status;
  }
}
module.exports = { Pilot, writeFrame };
