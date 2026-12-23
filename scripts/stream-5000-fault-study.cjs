'use strict';

// Seeded synthetic fault injection. Run after npm run build. No devices or inputs.
const assert = require('node:assert/strict');
const { Study, fixed, epoch } = require('./stream-5000-fake-peer.cjs');
const faults = ['expiry', 'manual', 'lost-target', 'lost-select', 'lost-stop', 'retained', 'native-missing',
  'silent', 'offline', 'relink', 'task', 'stale', 'reduction', 'no-change', 'permission', 'reversal'];
function runStudy(count = 512, seed = 23033) {
  let word = seed;
  function random(n) {
    word = (Math.imul(1664525, word) + 1013904223) >>> 0;
    return Math.floor(word * n / 4294967296);
  }
  const totals = { seed, count, released: 0, review: 0, droppedReplies: 0, contendedStops: 0, byFault: {} };
  for (let i = 0; i < count; i++) {
    const fault = faults[random(faults.length)];
    totals.byFault[fault] = (totals.byFault[fault] ?? 0) + 1;
    const s = new Study({
      retain: fault === 'retained', resume: fault !== 'native-missing',
      timeoutClears: !!random(2), disconnectClears: !!random(2),
    });
    const { peer, pilot, journal } = s;
    const mode = random(2) ? 'charge' : 'discharge';
    const watts = 100 + random(401);
    const start = s.begin({ ...fixed, mode, watts, stopAt:mode === 'charge' ? 80 : 20 });
    function drop(op, ms) {
      s.deliver(op, ms, true);
      totals.droppedReplies++;
      pilot.tick(epoch + ms + 2000);
      assert.equal(pilot.acknowledge(op.frame, epoch + ms + 2100, op.ticket).frame, undefined);
    }
    if (fault === 'lost-target') drop(start,0);
    else {
      s.deliver(start, 0);
      s.deliver(s.step(100), 100);
      const activation = s.step(200);
      if (fault === 'lost-select') drop(activation,200);
      else {
        s.deliver(activation, 200);
        assert.equal(s.step(400).state, 'observed');
        let ms = 400;
        const end = fault === 'expiry' ? 58000 : 2000 + random(55000);
        while (ms + 5000 < end && ms < 53000) {
          ms += 1000 + random(4000);
          const op = s.step(ms);
          assert.equal(op.state, 'observed');
          if (op.frame) s.deliver(op, ms);
        }
        if (fault === 'offline' || fault === 'silent') {
          if (fault === 'offline') peer.disconnect();
          peer.elapse(epoch + end + 60000);
          pilot.tick(epoch + end + 60000);
        } else if (fault === 'relink' || fault === 'permission') {
          s.step(end, fault === 'relink' ? { members:['other'] } : { permission:'view-only' });
        } else {
          for (let n = random(40) + 1; n; n--) peer.enqueue(['widget','flow','repair'][random(3)]);
          const prior = peer.events.length;
          let stop;
          if (['reduction','no-change'].includes(fault)) {
            const old = peer.power;
            const reduce = s.step(end, {}, {}, false, Math.floor(watts/2));
            s.deliver(reduce, end);
            if (fault === 'no-change') peer.power = old;
            stop = s.step(end+100);
            if (fault === 'reduction') {
              assert.equal(stop.state, 'observed');
              if (stop.frame) s.deliver(stop, end+100);
              stop = s.step(end+200, {}, {}, true);
            }
          } else if (fault === 'task') stop = s.step(end,{tasksClear:false});
          else if (fault === 'stale') stop = s.step(end,{measuredAt:epoch});
          else if (fault === 'reversal') stop = s.step(end,{independentWatts:-peer.power});
          else {
            if (random(2)) pilot.stop(epoch+end);
            stop = s.step(end, {}, {}, fault !== 'expiry');
          }
          assert.equal(stop.state, 'releasing', JSON.stringify({ i, fault, ms, end, stop, events:peer.events }));
          assert.equal(stop.deadline, epoch + 60000);
          // Requests are delivered on the same simulated instant as issue.
          const at = end + (fault === 'reduction' ? 200 : fault === 'no-change' ? 100 : 0);
          if (fault === 'lost-stop') drop(stop,at);
          else {
            assert.equal(s.deliver(stop,at).state, 'verifying-release');
            assert.equal(journal.size,1);
            s.step(at+50);
          }
          assert.equal(peer.events.at(-1),'stop');
          assert.equal(peer.queue.size,0);
          assert.ok(!peer.events.slice(prior).some(x => ['flow','widget','repair'].includes(x)));
          totals.contendedStops++;
        }
      }
    }
    const released = ['expiry','manual','task','stale','reduction','no-change','reversal'].includes(fault);
    assert.equal(pilot.status.state, released ? 'released' : 'review', fault);
    assert.equal(journal.size, released ? 0 : 1);
    assert.equal(peer.duplicates,0);
    for (const action of ['select','stop']) assert.ok(peer.events.filter(x=>x===action).length<=1);
    assert.equal(peer.events.filter(x=>x==='target').length, ['reduction','no-change'].includes(fault) ? 2 : 1);
    if (released) {
      assert.ok(peer.native && !peer.point && !peer.power && !peer.target);
      assert.equal(pilot.status.evidence.restored,true);
    } else {
      assert.equal(pilot.status.action, 'operator-stop-required');
      assert.equal(new Study({},journal).begin().frame,undefined);
    }
    peer.connected = true;
    assert.equal(s.step(150000).frame,undefined);
    assert.equal(pilot.status.state, released ? 'released' : 'review');
    totals[pilot.status.state]++;
    journal.close();
  }
  return totals;
}
if (require.main === module) console.log(JSON.stringify(runStudy(10000), null, 2));
module.exports = { runStudy };
