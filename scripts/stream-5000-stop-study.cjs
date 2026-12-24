'use strict';

// Stopwatch for a synthetic linked pair. No socket or register implementation.
// The two-word response is hypothetical and is never tried on a device.
const { Study, epoch } = require('./stream-5000-fake-peer.cjs');
const { binding } = require('./stream-5000-study-journal.cjs');
const { stopBudget } = require('./stream-5000-control-pilot.cjs');

function schedule(paired) {
  if (typeof paired !== 'boolean') throw Error('plan');
  const link = ['role','group'];
  const member = ['serial',...link,...link].map(key => 'member.'+key);
  const owner = paired ? ['pair','pair'] : ['point','target','target','point'];
  const main = ['serial',...link,'version',...owner,'version',...link].map(key => 'main.'+key);
  return [...member,...main,...member];
}

// Compare each response at receipt time. A later good observation cannot
// overwrite a missing or conflicting earlier one. No retry or fallback.
function confirms(expected, plan, receive) {
  const pin = binding(expected)?.pin;
  if (!pin || expected.members.length !== 1 || expected.role !== 'main'
    || expected.permission !== 'simulated-control' || expected.qualified !== expected.model+'/'+expected.version
    || expected.values?.point !== 1 || expected.values.pointAfter !== 1
    || !Number.isInteger(expected.target) || expected.target === 0 || Math.abs(expected.target) > 500
    || expected.target !== expected.targetAfter) return false;
  const main = { serial:expected.main, role:'main', group:expected.group, version:expected.version,
    point:1, target:expected.target };
  const member = { serial:expected.members[0], role:'member', group:expected.group };
  for (const [index, key] of plan.entries()) {
    const [who, field] = key.split('.');
    const unit = who === 'main' ? main : member;
    const wanted = field === 'pair' ? [main.point, main.target] : [unit[field]];
    const reply = receive({ index, key, values:[...wanted], pin });
    if (reply?.index !== index || reply.key !== key || reply.pin !== pin
      || !Array.isArray(reply.values) || reply.values.length !== wanted.length
      || !wanted.every((v,i) => Object.hasOwn(reply.values,i) && reply.values[i] === v)) return false;
  }
  return true;
}

function trial({ paired, setup, perRead, ack, replyMargin = 0 }, receive = row => row) {
  const plan = schedule(paired);
  if (![setup,perRead,ack,replyMargin].every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= stopBudget)
    || !perRead || !ack) throw Error('timing');
  const s = new Study();
  try {
    s.select();
    if (s.step(500).state !== 'observed') throw Error('setup');
    const expected = s.peer.observe(epoch+500);
    if (s.pilot.stop(epoch+1000).state !== 'stop-due') throw Error('stop');
    let elapsed = setup;
    let reads = 0;
    const checked = confirms(expected, plan, row => {
      if (elapsed >= stopBudget) return;
      ++reads;
      elapsed += perRead;
      if (elapsed < stopBudget) return receive(row);
    });
    const ready = 1000 + Math.min(elapsed,stopBudget);
    // The margin is chosen before the trial and cannot depend on the future
    // response. Refusal also needs an independent stop. It is never success.
    const deferred = checked && elapsed + replyMargin >= stopBudget;
    const dispatch = checked && !deferred;
    if (!dispatch) {
      if (elapsed >= stopBudget) s.pilot.tick(epoch+ready);
      else s.pilot.step(null,epoch+ready);
    } else {
      const op = s.step(ready);
      const deliver = s.send(op,ready);
      if (!deliver) throw Error('dispatch');
      // Count the full reply delay, including the peer's 1 ms echo.
      deliver(ready+ack-1);
    }
    const { state, action } = s.pilot.status;
    const accepted = state === 'verifying-release';
    const projected = setup + plan.length*perRead + ack;
    const sent = s.peer.events.filter(e => e === 'stop').length;
    if (accepted !== (dispatch && projected < stopBudget) || sent !== Number(dispatch)
      || !s.journal.size || s.peer.duplicates) throw Error('unsafe-result');
    if (!accepted) {
      if (action !== 'operator-stop-required' || s.pilot.stop(epoch+10000).frame
        || new Study({},s.journal,epoch+90000).begin().frame) throw Error('unfenced');
    }
    return { accepted, reads, sent, projected, action, deferred };
  } finally { s.journal.close(); }
}

function profile() {
  return [[false,0],[true,0],[false,300],[true,300]].map(([paired,replyMargin]) => {
    const requests = schedule(paired).length;
    const row = { requests, replyMargin, deferred:0, trials:0, missed:0, skipped:0, uncertain:0, latestAckMs:0, worstProjectedMs:0 };
    for (const perRead of [10,25,50,75,100,150,200]) {
      for (const setup of [0,100,300]) {
        for (const ack of [25,100,300]) {
          const r = trial({ paired, setup, perRead, ack, replyMargin });
          if (r.deferred) ++row.deferred;
          ++row.trials;
          if (r.accepted) row.latestAckMs = Math.max(row.latestAckMs,r.projected);
          else {
            ++row.missed;
            if (r.sent) ++row.uncertain;
            else ++row.skipped;
          }
          row.worstProjectedMs = Math.max(row.worstProjectedMs,r.projected);
        }
      }
    }
    return row;
  });
}
module.exports = { schedule, trial, profile };
if (require.main === module) console.log(JSON.stringify(profile()));
